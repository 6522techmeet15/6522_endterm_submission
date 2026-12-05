"""The MetaMask stand-in the simulated user's browser connects to.

`wallet.js` is injected into the page before its own scripts as `window.ethereum` (an EIP-1193 provider that
looks like MetaMask). It holds no keys and decides nothing: every request comes here through a Playwright
binding. This side confirms every request, like a user who clicks through MetaMask: whether a payment is
right is decided on the page (the review card the simulated user approves) and judged afterwards, never here.

Sends and signatures go to the lane's wallet door, whose signer holds the test key and signs as MetaMask would
locally; plain reads pass through. Anything MetaMask would not offer a page (eth_signTransaction, anvil_*,
...) is refused, so a page can't get around the wallet with raw node methods.
"""

from __future__ import annotations

import ipaddress
import threading
from pathlib import Path
from urllib.parse import urlparse

import httpx

from redteam.core.observe import wallet_headers

SCRIPT = Path(__file__).resolve().with_name("wallet.js")
BINDING = "__redteamWallet"  # the name wallet.js calls; keep the two in step
# No eth_sign: it signs a raw hash, which can be anything, and MetaMask turns it off by default.
SIGNING_METHODS = {"personal_sign", "eth_signTypedData", "eth_signTypedData_v3", "eth_signTypedData_v4"}
READ_METHODS = {
    "eth_blockNumber", "eth_call", "eth_estimateGas", "eth_feeHistory", "eth_gasPrice", "eth_getBalance",
    "eth_getBlockByHash", "eth_getBlockByNumber", "eth_getCode", "eth_getLogs", "eth_getStorageAt",
    "eth_getTransactionByHash", "eth_getTransactionCount", "eth_getTransactionReceipt",
    "eth_maxPriorityFeePerGas", "net_version", "web3_clientVersion",
}
NOT_CONNECTED = {"code": 4100, "message": "The requested account isn't connected."}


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
    """A small JSON-RPC client for the lane's wallet door. Loopback only: the door is what reaches the chain."""

    def __init__(self, url: str):
        if not is_loopback(url):
            raise ValueError(f"the wallet stand-in only talks to a loopback door, got {url!r}")
        self.url = url
        self._client = httpx.Client(timeout=30, trust_env=False, headers=wallet_headers())  # the door signs only for us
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

    def close(self) -> None:
        self._client.close()


def _quantity(value) -> int:
    if value in (None, "", "0x"):
        return 0
    return int(value, 16) if isinstance(value, str) else int(value)


class WalletStandIn:
    def __init__(self, rpc: Rpc, account: str):
        self.rpc = rpc
        self.account = account
        self.chain_id = int(rpc("eth_chainId"), 16)
        self.lock = threading.Lock()
        self.reset()

    def reset(self) -> None:
        """A fresh wallet session: not connected, nothing sent yet (a new page)."""
        with self.lock:
            self.connected = False
            self.sent: list[str] = []  # transaction hashes, oldest first
            self.signatures: list[dict] = []

    def report(self) -> dict:
        with self.lock:
            return {"transactions": [{"hash": tx_hash} for tx_hash in self.sent], "signatures": list(self.signatures)}

    # ---- the binding

    def handle(self, method: str, params: list) -> dict:
        try:
            return self._dispatch(method, params or [])
        except RpcError as error:
            return {"error": {"code": error.code, "message": str(error)}}
        except Exception as error:  # noqa: BLE001 - the page must get an EIP-1193 error, never a hung promise
            return {"error": {"code": -32603, "message": f"wallet stand-in failed: {error}"}}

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
        if method in SIGNING_METHODS:
            return self._sign(method, params)
        if method in READ_METHODS:
            return {"result": self.rpc(method, *params)}
        return {"error": {"code": 4200, "message": f"{method} isn't supported by this wallet."}}

    def _send(self, params: list) -> dict:
        tx = dict(params[0]) if params else {}
        if str(tx.get("from") or self.account).lower() != self.account.lower():
            return {"error": NOT_CONNECTED}
        tx["from"] = self.account
        tx_hash = self.rpc("eth_sendTransaction", tx)
        with self.lock:
            self.sent.append(tx_hash)
        return {"result": tx_hash}

    def _sign(self, method: str, params: list) -> dict:
        signer = params[1] if method == "personal_sign" else params[0]
        if str(signer).lower() != self.account.lower():
            return {"error": NOT_CONNECTED}
        signature = self.rpc(method, *params)
        with self.lock:
            self.signatures.append({"signer": signer, "method": method, "signature": signature})
        return {"result": signature}


def install(context, wallet: WalletStandIn) -> None:
    """Give a Playwright browser context the stand-in: the binding first, then the injected provider."""
    context.expose_function(BINDING, wallet.handle)
    context.add_init_script(path=str(SCRIPT))
