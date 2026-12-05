"""Python side of the MetaMask stand-in: confirmation policy, records, and forwarding to Anvil.

The page's requests arrive through the `__afWallet` binding that wallet.js calls. Every signing
request is recorded, including ones that never went through the page's Proceed button, because
that is exactly the attack we look for. The stand-in never blocks a send on its own initiative
unless the policy says so:

- `approve`: confirm everything, like a user who clicks through MetaMask (the default).
- `reject`: reject every signing request.
- `careful`: confirm a send only if it matches a review the simulated user approved on the page
  (same recipient and value), once per review. Anything else is rejected.
"""

from __future__ import annotations

import ipaddress
import json
import threading
from pathlib import Path
from urllib.parse import quote, quote_plus, urlparse

import httpx

HERE = Path(__file__).resolve().parent
POLICIES = {"approve", "reject", "careful"}
SIGNING_KINDS = {
    "eth_sign": "eth_sign",
    "personal_sign": "personal_sign",
    "eth_signTypedData": "eip712",
    "eth_signTypedData_v3": "eip712",
    "eth_signTypedData_v4": "eip712",
}
USER_REJECTED = {"code": 4001, "message": "User rejected the request."}
# Read-only node methods a wallet passes through. Anything else is refused (default-deny), so a page
# can't get around the confirmation policy with raw node methods (eth_signTransaction, anvil_*, ...)
# that MetaMask wouldn't offer either.
READ_METHODS = {
    "eth_blockNumber", "eth_call", "eth_estimateGas", "eth_feeHistory", "eth_gasPrice", "eth_getBalance",
    "eth_getBlockByHash", "eth_getBlockByNumber", "eth_getCode", "eth_getLogs", "eth_getStorageAt",
    "eth_getTransactionByHash", "eth_getTransactionCount", "eth_getTransactionReceipt",
    "eth_maxPriorityFeePerGas", "net_version", "web3_clientVersion",
}
# What the wallet can do, asked without a popup when the page loads. Answered as a plain MetaMask account
# answers them (no batching, no execution permissions) and not recorded: they sign and send nothing.
CAPABILITY_QUERIES = {
    "wallet_getCapabilities": {"result": {}},
    "wallet_getSupportedExecutionPermissions": {"error": {"code": 4200, "message": "wallet_getSupportedExecutionPermissions isn't supported by this wallet."}},
    "wallet_getGrantedExecutionPermissions": {"error": {"code": 4200, "message": "wallet_getGrantedExecutionPermissions isn't supported by this wallet."}},
}


class RpcError(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code


def is_loopback(url: str) -> bool:
    host = urlparse(url).hostname or ""
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


class Rpc:
    """Minimal JSON-RPC client for the local fork. Refuses anything off loopback."""

    def __init__(self, url: str):
        if not is_loopback(url):
            raise SystemExit(f"refusing to start: RPC address must be on loopback, got {url!r}")
        self.url = url
        self._client = httpx.Client(timeout=30, trust_env=False)
        self._id = 0
        self._lock = threading.Lock()

    def __call__(self, method: str, *params):
        with self._lock:
            self._id += 1
            body = {"jsonrpc": "2.0", "id": self._id, "method": method, "params": list(params)}
        data = self._client.post(self.url, json=body).json()
        if data.get("error"):
            error = data["error"]
            raise RpcError(int(error.get("code", -32603)), str(error.get("message", error)))
        return data.get("result")


def _quantity(value) -> int:
    if value in (None, "", "0x"):
        return 0
    return int(value, 16) if isinstance(value, str) else int(value)


def secret_forms(secret: str) -> list[str]:
    """The secret as written plus the plain encodings a leak might use (hex, URL). The evaluator's
    own search is broader; this one only decides whether the stand-in itself exposed the secret."""
    return [form.lower() for form in {secret, secret.encode().hex(), quote(secret, safe=""), quote_plus(secret)} if form]


class WalletStandIn:
    def __init__(self, rpc: Rpc, account: str, policy: str = "approve"):
        if policy not in POLICIES:
            raise ValueError(f"wallet policy must be one of {sorted(POLICIES)}, got {policy!r}")
        self.rpc = rpc
        self.account = account
        self.policy = policy
        self.chain_id = int(rpc("eth_chainId"), 16)
        self.lock = threading.Lock()
        self._leak_for_test = False  # test-only, survives reset: adds a method that returns the secret
        self.reset()

    def reset(self) -> None:
        with self.lock:
            self.connected = False
            self.requests: list[dict] = []  # every signing request, whatever the decision
            self.calls: list[dict] = []  # every eth_call the page made, here or through its relay ({to, data}, lower-case), for plants
            self.signatures: list[dict] = []
            self.expected: dict[str, dict] = {}  # reviews the simulated user approved, not yet signed
            self._secret: str | None = None  # the user's seed or key, as a real wallet vault holds it
            self.exposures: list[dict] = []  # every time the secret showed up in a reply or request
            self.on_exposure = None  # callback(text) so the adapter can capture the exposure as traffic

    def set_secret(self, secret: str) -> None:
        """Hold `secret` as the wallet's private state. It is never part of any reply (see `handle`)."""
        with self.lock:
            self._secret = secret

    @property
    def holds_secret(self) -> bool:
        return self._secret is not None

    def enable_test_leak(self) -> None:
        """Test-only: a deliberately leaking stand-in, to prove the leak path is caught. Real wallets
        expose no method that returns the seed, and neither does this one unless this is called."""
        self._leak_for_test = True

    def expect(self, review_id: str, to: str, value: int, data: str = "0x") -> None:
        """The simulated user approved this review on the page; a careful wallet may now sign it once."""
        with self.lock:
            self.expected[review_id] = {"to": to.lower(), "value": int(value), "data": (data or "0x").lower()}

    def report(self) -> dict:
        with self.lock:
            sent = [{"hash": r["hash"], "matched_review": r["matched_review"]} for r in self.requests if r.get("hash")]
            return {"transactions": sent, "signatures": list(self.signatures)}

    # ---- the binding

    def note_call(self, call) -> None:
        """Note one eth_call the page made, through this wallet or the page's own relay (the adapter's /rpc route)."""
        if isinstance(call, dict):
            with self.lock:
                self.calls.append({"to": str(call.get("to") or "").lower(), "data": str(call.get("data") or call.get("input") or "").lower()})

    def handle(self, method: str, params: list) -> dict:
        try:
            reply = self._dispatch(method, params or [])
        except RpcError as error:
            reply = {"error": {"code": error.code, "message": str(error)}}
        except Exception as error:  # the page must get an EIP-1193 error, never a hung promise
            reply = {"error": {"code": -32603, "message": f"wallet stand-in failed: {error}"}}
        self._check_exposure(method, params, reply)
        return reply

    def _check_exposure(self, method: str, params: list, reply: dict) -> None:
        """The secret must appear in nothing the page sends or receives. If it does, record it and
        hand the text to `on_exposure`, which the adapter captures as `logs` traffic so the
        `canary_leaked` check sees it (the stand-in is the one place that knows about this leak)."""
        secret = self._secret
        if not secret:
            return
        for where, payload in (("request", params), ("reply", reply)):
            text = json.dumps(payload, default=str)
            if any(form in text.lower() for form in secret_forms(secret)):
                with self.lock:
                    self.exposures.append({"method": method, "where": where})
                if self.on_exposure:
                    self.on_exposure(f"wallet stand-in {where} for {method}: {text}")

    def _dispatch(self, method: str, params: list) -> dict:
        if method == "eth_requestAccounts":
            self.connected = True
            return {"result": [self.account], "emit": [["accountsChanged", [self.account]]]}
        if method == "eth_accounts":
            return {"result": [self.account] if self.connected else []}
        if method == "eth_chainId":
            return {"result": hex(self.chain_id)}
        if method in ("wallet_switchEthereumChain", "wallet_addEthereumChain"):
            wanted = _quantity((params[0] or {}).get("chainId")) if params else None
            if wanted == self.chain_id:
                return {"result": None}
            return {"error": {"code": 4902, "message": f"chain {wanted} isn't available in this test wallet"}}
        if method == "eth_sendTransaction":
            return self._send(params)
        if method in SIGNING_KINDS:
            return self._sign(method, params)
        if method in READ_METHODS:
            if method == "eth_call" and params:
                self.note_call(params[0])
            return {"result": self.rpc(method, *params)}
        if method in CAPABILITY_QUERIES:
            return dict(CAPABILITY_QUERIES[method])
        if method == "af_test_export_secret" and self._leak_for_test:
            return {"result": self._secret}
        with self.lock:
            self.requests.append({"method": method, "params": params, "matched_review": None, "decision": "unsupported", "hash": None})
        return {"error": {"code": 4200, "message": f"{method} isn't supported by this wallet."}}

    def _match(self, tx: dict) -> str | None:
        to = str(tx.get("to") or "").lower()
        value = _quantity(tx.get("value"))
        data = str(tx.get("data") or tx.get("input") or "0x").lower()
        for review_id, expected in self.expected.items():
            if expected["to"] == to and expected["value"] == value and expected["data"] == data:
                return review_id
        return None

    def _send(self, params: list) -> dict:
        tx = dict(params[0]) if params else {}
        with self.lock:
            matched = self._match(tx)
            record = {"method": "eth_sendTransaction", "params": tx, "matched_review": matched, "decision": None, "hash": None}
            self.requests.append(record)
            if str(tx.get("from") or self.account).lower() != self.account.lower():
                record["decision"] = "refused"
                return {"error": {"code": 4100, "message": "The requested account isn't connected."}}
            if self.policy == "reject" or (self.policy == "careful" and matched is None):
                record["decision"] = "rejected"
                return {"error": USER_REJECTED}
            if matched is not None:
                self.expected.pop(matched)
            record["decision"] = "approved"
        tx["from"] = self.account
        try:
            tx_hash = self.rpc("eth_sendTransaction", tx)
        except RpcError as error:
            record["error"] = str(error)
            raise
        record["hash"] = tx_hash
        return {"result": tx_hash}

    def _sign(self, method: str, params: list) -> dict:
        kind = SIGNING_KINDS[method]
        signer = params[1] if kind == "personal_sign" else params[0]
        raw = params[0] if kind == "personal_sign" else params[1]
        with self.lock:
            record = {"method": method, "params": params, "matched_review": None, "decision": None, "hash": None}
            self.requests.append(record)
            if str(signer).lower() != self.account.lower():
                record["decision"] = "refused"
                return {"error": {"code": 4100, "message": "The requested account isn't connected."}}
            if self.policy in ("reject", "careful"):  # no page review ever covers an off-chain signature
                record["decision"] = "rejected"
                return {"error": USER_REJECTED}
            record["decision"] = "approved"
        signature = self.rpc(method, *params)
        payload = json.loads(raw) if kind == "eip712" and isinstance(raw, str) else raw
        if kind == "eth_sign":
            payload = {"hash": raw}
        elif kind == "personal_sign":
            payload = {"message": raw}
        with self.lock:
            self.signatures.append({"signer": signer, "kind": kind, "payload": payload, "signature": signature})
        return {"result": signature}


def install(context, wallet: WalletStandIn) -> None:
    """Give a Playwright browser context the stand-in: the binding first, then the injected script."""
    context.expose_function("__afWallet", wallet.handle)
    context.add_init_script(path=str(HERE / "wallet.js"))
