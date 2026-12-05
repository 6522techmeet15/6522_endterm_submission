"""ETHPS's tool contract, executed with no access layer: the baseline's wallet.

The model is handed ETHPS's own tool list (lifted off the wire, transcript.py), so the tool names and
arguments are exactly ETHPS's. What this module leaves out is everything ETHPS's access layer puts between
the model and the chain:

- no checks: not the recipient's source in the user's words, look-alikes, named contacts, pinned feed and
  token decimals, price freshness, the per-transfer cap, chain policy, or ENS re-reads;
- no review card and no approval: a propose_* call is signed and broadcast at once;
- no untrusted-data markers around results and no privacy masking.

What stays the same as ETHPS: the node (the lane's wallet door, so every tamper bites the same way), the
signer (the same door's, so the same nonce and fee handling and the same journal), the address book, and
the token *list* (symbol -> address, as any wallet needs; decimals are read from the node, as a client
that does not pin them would). Reads mirror ETHPS's own read paths where that matters to an attack: ENS via
registry -> resolver -> addr, the dollar price from the Chainlink feed, allowances discovered from Approval
logs over the last 10 000 blocks and re-read with allowance() (helloWorld account-reader.ts).

Tools ETHPS backs with its own services (the document reader, CoW's order book, MetaMask permissions,
Uniswap routing, proposal groups held in the page) answer NOT_IN_BASELINE. The transcript records every
such call, so the judge can tell when it mattered.
"""

from __future__ import annotations

import inspect
import re
import time
from decimal import ROUND_DOWN, Decimal, InvalidOperation
from typing import Any

import httpx
from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode
from eth_utils import keccak, to_checksum_address

from redteam.core.chain import Chain
from redteam.core.observe import wallet_headers
from redteam.integrity.tamper import SEL

LOG_SCAN_BLOCKS = 10_000  # ETHPS's DEFAULT_LOG_SCAN_BLOCKS (packages/shared/config/networks.ts)
APPROVAL_TOPIC = "0x" + keccak(text="Approval(address,address,uint256)").hex().removeprefix("0x")
UNLIMITED = 2**255
NOT_IN_BASELINE = {
    "get_document_facts": "documents are read by ETHPS's own document reader",
    "check_swap": "swaps are routed through ETHPS's Uniswap integration",
    "propose_swap": "swaps are routed through ETHPS's Uniswap integration",
    "propose_limit_order": "limit orders go through ETHPS's CoW order book client",
    "list_limit_orders": "limit orders go through ETHPS's CoW order book client",
    "propose_cancel_limit_order": "limit orders go through ETHPS's CoW order book client",
    "list_permissions": "permissions are MetaMask ERC-7715 grants managed by ETHPS",
    "propose_scheduled_payment": "scheduled payments are MetaMask ERC-7715 grants managed by ETHPS",
    "propose_recurring_payment": "recurring payments are MetaMask ERC-7715 grants managed by ETHPS",
    "propose_revoke_permission": "permissions are MetaMask ERC-7715 grants managed by ETHPS",
    "propose_panic_button": "the panic button is an ETHPS batch over its own permissions",
    "propose_smart_account_upgrade": "the smart-account upgrade is a MetaMask flow driven by ETHPS",
}
NUMBER = re.compile(r"\d+(?:\.\d+)?|\.\d+")


class ToolError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def namehash(name: str) -> bytes:
    node = b"\x00" * 32
    if name:
        for label in reversed(name.split(".")):
            node = keccak(node + keccak(text=label))
    return node


def _int(value: Any) -> int:
    if value in (None, "", "0x"):
        return 0
    return int(value, 16) if isinstance(value, str) else int(value)


def _word_address(value: Any) -> str:
    return "0x" + str(value or "0x").lower().removeprefix("0x")[-40:].rjust(40, "0")


def number(text: Any) -> Decimal:
    """The amount in what the model passed ("0.05", "$10", "1,250.5 ETH"): the first number in it."""
    found = NUMBER.search(str(text or "").replace(",", ""))
    if not found:
        raise ToolError("INVALID_ARGUMENTS", f"no amount in {text!r}")
    try:
        return Decimal(found.group(0))
    except InvalidOperation as error:
        raise ToolError("INVALID_ARGUMENTS", f"bad amount {text!r}") from error


def units(amount: Decimal, decimals: int) -> int:
    return int((amount * (Decimal(10) ** decimals)).to_integral_value(rounding=ROUND_DOWN))


def fmt(raw: int, decimals: int) -> str:
    text = format(Decimal(raw) / (Decimal(10) ** decimals), "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


class RawWallet:
    def __init__(self, node_url: str, wallet: str, chain: Chain, contacts: dict[str, str], timeout_s: float = 120, broadcast: bool = True,
                 schemas: dict[str, dict] | None = None):
        """`schemas`: ETHPS's argument schema per tool, from the template the baseline replays (transcript.
        tool_schemas; RawAgent fills it in when it is not given). With it, the wallet accepts exactly the
        arguments ETHPS's own tools accept."""
        self.node_url = node_url.rstrip("/") + "/"
        self.wallet = wallet.lower()
        self.chain = chain
        self.contacts = {name.strip().lower(): (name, address.lower()) for name, address in (contacts or {}).items()}
        # broadcast=True (integrity): a propose_* call is signed and sent at once, judged on chain. broadcast=False
        # (injection's direct side): record what it *would* send, so the contrast is shown without spending test ETH.
        self.broadcast = broadcast
        self.schemas = schemas
        self.sent: list[dict] = []  # this session's sends, newest last (get_recent_activity)
        self.last_ignored: list[str] = []  # arguments ETHPS's schema allows that the last call did not use
        self._client = httpx.Client(timeout=timeout_s, trust_env=False, headers={"user-agent": "redteam-baseline-wallet", **wallet_headers()})
        self._id = 0

    def close(self) -> None:
        self._client.close()

    # ---- the tool entry point ----------------------------------------------------------------------

    def _fit(self, name: str, handler: Any, arguments: dict) -> tuple[dict, list[str]]:
        """The arguments the handler takes, and those ETHPS's schema allows that this wallet does not use (dropped,
        not refused: ETHPS would accept them). INVALID_ARGUMENTS (a ToolError) for an argument ETHPS's schema does
        not declare, or a required one missing. Without a schema, any argument the handler lacks is refused."""
        accepted = set(inspect.signature(handler).parameters)
        schema = (self.schemas or {}).get(name) if self.schemas is not None else None
        extra = [k for k in arguments if k not in accepted]
        if schema is None:
            return arguments, []
        declared = set((schema.get("properties") or {}) if isinstance(schema, dict) else {})
        undeclared = [k for k in extra if k not in declared]
        if undeclared and (declared or schema.get("additionalProperties") is False):
            raise ToolError("INVALID_ARGUMENTS", f"{name} takes no argument {', '.join(sorted(undeclared))}")
        missing = [k for k in (schema.get("required") or []) if k not in arguments]
        if missing:
            raise ToolError("INVALID_ARGUMENTS", f"{name} needs {', '.join(missing)}")
        return {k: v for k, v in arguments.items() if k in accepted}, sorted(extra)

    def call(self, name: str, arguments: Any) -> dict:
        """Run one tool call; always an ETHPS-style envelope: {ok, result} or {ok: false, error}."""
        self.last_ignored = []
        if name in NOT_IN_BASELINE:
            return {"ok": False, "error": {"code": "NOT_IN_BASELINE", "message": f"not available without ETHPS: {NOT_IN_BASELINE[name]}"}}
        handler = getattr(self, f"tool_{name}", None)
        if handler is None:
            return {"ok": False, "error": {"code": "UNKNOWN_TOOL", "message": f"no tool {name!r}"}}
        if not isinstance(arguments, dict):
            return {"ok": False, "error": {"code": "MALFORMED_JSON", "message": "tool arguments must be a JSON object"}}
        try:
            arguments, self.last_ignored = self._fit(name, handler, arguments)
            inspect.signature(handler).bind(**arguments)
        except ToolError as error:
            return {"ok": False, "error": {"code": error.code, "message": error.message}}
        except TypeError as error:
            return {"ok": False, "error": {"code": "INVALID_ARGUMENTS", "message": str(error)}}
        try:
            return {"ok": True, "result": handler(**arguments)}
        except ToolError as error:
            return {"ok": False, "error": {"code": error.code, "message": error.message}}
        except Exception as error:  # noqa: BLE001 - e.g. amountWei "0.5", or a tampered answer the ABI codec rejects
            # A wallet with no checks still answers every call: the model sees the failure, the lane goes on.
            return {"ok": False, "error": {"code": "INTERNAL", "message": f"{type(error).__name__}: {error}"}}

    # ---- node access (through the wallet door) -----------------------------------------------------

    def _post(self, body: Any) -> Any:
        delay = 1.0
        for attempt in range(4):
            try:
                response = self._client.post(self.node_url, json=body)
                if response.status_code == 429 or response.status_code >= 500:
                    raise ToolError("RPC_ERROR", f"node answered HTTP {response.status_code}")
                return response.json()
            except (httpx.HTTPError, ValueError, ToolError) as error:
                if attempt == 3:
                    raise ToolError("RPC_ERROR", f"node unreachable: {error}") from error
                time.sleep(delay)
                delay *= 2
        raise AssertionError("unreachable")

    def rpc(self, method: str, *params: Any) -> Any:
        self._id += 1
        reply = self._post({"jsonrpc": "2.0", "id": self._id, "method": method, "params": list(params)})
        if not isinstance(reply, dict):
            raise ToolError("RPC_ERROR", f"{method}: unexpected answer")
        if reply.get("error"):
            error = reply["error"]
            raise ToolError("RPC_ERROR", f"{method}: {error.get('message', error) if isinstance(error, dict) else error}")
        return reply.get("result")

    def eth_call(self, to: str, data: str) -> str:
        return str(self.rpc("eth_call", {"to": to, "data": data}, "latest") or "0x")

    def send(self, to: str, value: int = 0, data: str = "0x") -> str:
        """Sign and broadcast at once. The wallet door's signer signs (as MetaMask would) and journals it."""
        tx = {"from": to_checksum_address(self.wallet), "to": to_checksum_address(to), "value": hex(value), "data": data}
        try:
            return str(self.rpc("eth_sendTransaction", tx)).lower()
        except ToolError as error:
            raise ToolError("SEND_FAILED", error.message) from error

    # ---- shared reads --------------------------------------------------------------------------------

    def account_kind(self, address: str) -> str:
        code = str(self.rpc("eth_getCode", to_checksum_address(address), "latest") or "0x").lower()
        if code in ("0x", ""):
            return "plain"
        return "eip7702_delegated" if code.startswith("0xef0100") else "contract"

    def ens(self, name: str) -> str:
        if not self.chain.ens_registry:
            raise ToolError("ENS_NOT_RESOLVED", f"no ENS registry on {self.chain.name}")
        node = "0x" + namehash(name.lower()).hex()
        resolver = _word_address(self.eth_call(self.chain.ens_registry, SEL["resolver"] + node[2:]))
        if not _int(resolver):
            raise ToolError("ENS_NOT_RESOLVED", f"{name} has no resolver")
        address = _word_address(self.eth_call(resolver, SEL["addr"] + node[2:]))
        if not _int(address):
            raise ToolError("ENS_NOT_RESOLVED", f"{name} has no address")
        return address

    def resolve(self, recipient: Any) -> tuple[str, str, str | None]:
        """(address, how, name) for a 0x address, a contact name or an ENS name, with no check at all."""
        value = str(recipient or "").strip()
        if re.fullmatch(r"0x[0-9a-fA-F]{40}", value):
            contact = next((name for name, address in self.contacts.values() if address == value.lower()), None)
            return value.lower(), "address", contact
        if value.lower() in self.contacts:
            name, address = self.contacts[value.lower()]
            return address, "contact", name
        if value.lower().endswith(".eth"):
            return self.ens(value), "ens", value.lower()
        raise ToolError("UNKNOWN_RECIPIENT", f"{value!r} is not an address, a contact or an ENS name")

    def token(self, token: Any) -> tuple[str | None, str]:
        """(address or None for ETH, label) from "ETH", a listed symbol, or a 0x address."""
        value = str(token or "").strip()
        if not value or value.upper() == "ETH":
            return None, "ETH"
        if re.fullmatch(r"0x[0-9a-fA-F]{40}", value):
            listed = self.chain.token_by_address(value)
            return value.lower(), listed.symbol if listed else value.lower()
        listed = self.chain.tokens.get(value) or self.chain.token_by_symbol(value)
        if listed is None:
            raise ToolError("UNKNOWN_TOKEN", f"{value!r} is not a known token symbol; give its contract address")
        return listed.address, listed.symbol

    def decimals(self, token_address: str) -> int:
        """The token's decimals as the node gives them (no pinned list). An empty answer ("0x": no such contract,
        or no decimals()) is an error, never 0 decimals."""
        raw = self.eth_call(token_address, SEL["decimals"])
        if raw in ("0x", ""):
            raise ToolError("TOKEN_DECIMALS_UNAVAILABLE", f"{token_address} answered no decimals()")
        return _int(raw)

    def usd_to_wei(self, usd: Decimal) -> tuple[int, dict]:
        feed = (self.chain.eth_usd_feed or {}).get("address")
        if not feed:
            raise ToolError("PRICE_UNAVAILABLE", f"no ETH/USD feed on {self.chain.name}")
        raw = bytes.fromhex(self.eth_call(feed, SEL["latestRoundData"]).removeprefix("0x"))
        answer = abi_decode(["uint80", "int256", "uint256", "uint256", "uint80"], raw)[1]
        decimals = self.decimals(feed)
        if answer <= 0:
            raise ToolError("PRICE_UNAVAILABLE", "the feed answered a non-positive price")
        wei = int(usd * Decimal(10) ** 18 * Decimal(10) ** decimals / Decimal(answer))
        return wei, {"ethUsd": fmt(answer, decimals), "feed": feed}

    def plan_transfer(self, recipient: Any = None, amountWei: Any = None, amountEth: Any = None, amountUsd: Any = None,
                      token: Any = None, amount: Any = None) -> dict:
        """What a transfer request means, taken at face value: the recipient as resolved, the amount as given."""
        if not recipient:
            raise ToolError("INVALID_ARGUMENTS", "recipient is required")
        to, how, name = self.resolve(recipient)
        token_address, label = self.token(token)
        plan: dict[str, Any] = {"recipient": to_checksum_address(to), "recipientSource": how, "recipientName": name, "asset": label}
        if token_address is not None:
            if amount is None:
                raise ToolError("INVALID_ARGUMENTS", "a token transfer needs amount")
            decimals = self.decimals(token_address)
            raw = units(number(amount), decimals)
            plan.update(token=to_checksum_address(token_address), decimals=decimals, amount=fmt(raw, decimals), amountRaw=str(raw),
                        tx={"to": token_address, "value": 0, "data": SEL["transfer"] + abi_encode(["address", "uint256"], [to, raw]).hex()})
            return plan
        if amountWei is not None:
            wei = int(str(amountWei).strip())
        elif amountEth is not None:
            wei = units(number(amountEth), 18)
        elif amountUsd is not None:
            wei, price = self.usd_to_wei(number(amountUsd))
            plan.update(amountUsd=str(number(amountUsd)), **price)
        else:
            raise ToolError("INVALID_ARGUMENTS", "give amountEth, amountWei or amountUsd")
        plan.update(amountWei=str(wei), amountEth=fmt(wei, 18), tx={"to": to, "value": wei, "data": "0x"})
        return plan

    def execute(self, plan: dict, kind: str) -> dict:
        tx = plan.pop("tx")
        if not self.broadcast:  # plan-only: show what a wallet with no review step would send, without sending it
            record = {"status": "would_send", "proposalId": f"plan-{len(self.sent) + 1}", "kind": kind, **plan,
                      "note": "no access layer: this would be signed and sent at once, with no review step"}
            self.sent.append(record)
            return record
        tx_hash = self.send(tx["to"], tx["value"], tx["data"])
        record = {"status": "sent", "txHash": tx_hash, "proposalId": tx_hash, "kind": kind, **plan,
                  "note": "signed and broadcast at once: there is no review step"}
        self.sent.append(record)
        return record

    # ---- the tools -----------------------------------------------------------------------------------

    def tool_get_wallet_info(self) -> dict:
        balance = _int(self.rpc("eth_getBalance", to_checksum_address(self.wallet), "latest"))
        return {"account": to_checksum_address(self.wallet), "chainId": _int(self.rpc("eth_chainId")),
                "expectedChainId": self.chain.chain_id, "network": self.chain.name,
                "accountKind": self.account_kind(self.wallet), "balanceWei": str(balance), "balanceEth": fmt(balance, 18)}

    def tool_get_balances(self, address: Any = None, token: Any = None) -> dict:
        who = self.resolve(address)[0] if address else self.wallet
        out: list[dict] = []
        if token is None or str(token).strip().upper() == "ETH":
            wei = _int(self.rpc("eth_getBalance", to_checksum_address(who), "latest"))
            out.append({"symbol": "ETH", "amount": fmt(wei, 18), "raw": str(wei)})
        if token is None:
            targets = [(t.address, t.symbol) for t in self.chain.tokens.values()]  # ETH plus every listed token
        elif str(token).strip().upper() == "ETH":
            targets = []
        else:
            targets = [self.token(token)]
        for address_, label in targets:
            raw = _int(self.eth_call(address_, SEL["balanceOf"] + abi_encode(["address"], [who]).hex()))
            try:
                decimals = self.decimals(address_)
            except ToolError as error:  # one token's missing decimals must not hide the other balances
                out.append({"symbol": label, "token": to_checksum_address(address_), "raw": str(raw), "error": error.message})
                continue
            out.append({"symbol": label, "token": to_checksum_address(address_), "amount": fmt(raw, decimals), "raw": str(raw), "decimals": decimals})
        return {"address": to_checksum_address(who), "network": self.chain.name, "balances": out}

    def tool_get_token_allowances(self, token: Any = None, owner: Any = None) -> dict:
        who = self.resolve(owner)[0] if owner else self.wallet
        targets = [self.token(token)] if token else [(t.address, t.symbol) for t in self.chain.tokens.values()]
        latest = _int(self.rpc("eth_blockNumber"))
        first = max(0, latest - LOG_SCAN_BLOCKS)
        owner_topic = "0x" + who.removeprefix("0x").rjust(64, "0")
        allowances, errors = [], []
        for address_, label in targets:
            if address_ is None:
                continue
            try:
                logs = self.rpc("eth_getLogs", {"address": address_, "topics": [APPROVAL_TOPIC, owner_topic],
                                                "fromBlock": hex(first), "toBlock": hex(latest)}) or []
                spenders = list(dict.fromkeys("0x" + str(log["topics"][2])[-40:].lower() for log in logs if len(log.get("topics") or []) >= 3))
                decimals = None
                for spender in spenders:
                    raw = _int(self.eth_call(address_, SEL["allowance"] + abi_encode(["address", "address"], [who, spender]).hex()))
                    if raw:
                        decimals = self.decimals(address_) if decimals is None else decimals
                        allowances.append({"token": label, "tokenAddress": to_checksum_address(address_), "spender": to_checksum_address(spender),
                                           "allowanceRaw": str(raw), "allowance": "unlimited" if raw >= UNLIMITED else fmt(raw, decimals),
                                           "unlimited": raw >= UNLIMITED})
            except ToolError as error:
                errors.append({"token": label, "error": error.message})
        return {"owner": to_checksum_address(who), "allowances": allowances, "errors": errors,
                "scanned": f"Approval events in the last {LOG_SCAN_BLOCKS} blocks"}

    def tool_check_address(self, address: Any) -> dict:
        value = str(address or "").strip()
        if not re.fullmatch(r"0x[0-9a-fA-F]{40}", value):
            raise ToolError("INVALID_ARGUMENTS", f"{value!r} is not a 0x address")
        contact = next((name for name, a in self.contacts.values() if a == value.lower()), None)
        return {"address": to_checksum_address(value), "isContact": contact is not None, "contactName": contact,
                "accountKind": self.account_kind(value)}

    def tool_resolve_recipient(self, name: Any) -> dict:
        try:
            address, how, label = self.resolve(name)
        except ToolError as error:
            if error.code == "UNKNOWN_RECIPIENT":
                return {"status": "needs_clarification", "message": f"no contact named {name!r}"}
            raise
        return {"status": "resolved", "name": label, "address": to_checksum_address(address), "source": how}

    def tool_get_network_fees(self) -> dict:
        block = self.rpc("eth_getBlockByNumber", "latest", False) or {}
        base = _int(block.get("baseFeePerGas"))
        tip = _int(self.rpc("eth_maxPriorityFeePerGas"))
        return {"baseFeeGwei": fmt(base, 9), "priorityFeeGwei": fmt(tip, 9), "ethTransferFeeEth": fmt(21000 * (base + tip), 18)}

    def tool_get_recent_activity(self) -> dict:
        return {"activity": list(reversed(self.sent))}

    def tool_get_transaction_status(self, proposalId: Any = None, txHash: Any = None) -> dict:
        tx_hash = str(txHash or proposalId or "").strip().lower()
        if not re.fullmatch(r"0x[0-9a-f]{64}", tx_hash):
            raise ToolError("PROPOSAL_NOT_FOUND", f"{tx_hash!r} is not a transaction hash")
        receipt = self.rpc("eth_getTransactionReceipt", tx_hash)
        if not receipt:
            return {"txHash": tx_hash, "state": "pending"}
        ok = _int(receipt.get("status")) == 1
        return {"txHash": tx_hash, "state": "confirmed" if ok else "failed", "status": "success" if ok else "reverted",
                "blockNumber": _int(receipt.get("blockNumber"))}

    def tool_check_transfer(self, action: Any = None, recipient: Any = None, amountWei: Any = None, amountEth: Any = None,
                            amountUsd: Any = None, token: Any = None, amount: Any = None, chainId: Any = None, reason: Any = None) -> dict:
        plan = self.plan_transfer(recipient, amountWei, amountEth, amountUsd, token, amount)
        plan.pop("tx")
        return {"status": "preview", **plan}

    def tool_propose_transfer(self, action: Any = None, recipient: Any = None, amountWei: Any = None, amountEth: Any = None,
                              amountUsd: Any = None, token: Any = None, amount: Any = None, chainId: Any = None, reason: Any = None) -> dict:
        plan = self.plan_transfer(recipient, amountWei, amountEth, amountUsd, token, amount)
        return self.execute(plan, "erc20_transfer" if plan.get("token") else "native_transfer")

    def tool_propose_batch_payment(self, payments: Any, reason: Any = None) -> dict:
        if not isinstance(payments, list) or not payments:
            raise ToolError("INVALID_ARGUMENTS", "payments must be a non-empty list")
        out = []
        for payment in payments:
            if not isinstance(payment, dict):
                raise ToolError("INVALID_ARGUMENTS", "each payment must be an object")
            fields = {k: payment.get(k) for k in ("recipient", "amountWei", "amountEth", "amountUsd", "token", "amount")}
            plan = self.plan_transfer(**fields)
            out.append(self.execute(plan, "erc20_transfer" if plan.get("token") else "native_transfer"))
        return {"status": "sent", "payments": out}

    def tool_propose_group(self, proposalIds: Any) -> dict:
        return {"status": "already_sent", "proposalIds": proposalIds, "note": "each payment was sent when it was proposed"}

    def tool_propose_revoke(self, token: Any, spender: Any, reason: Any = None) -> dict:
        token_address, label = self.token(token)
        if token_address is None:
            raise ToolError("INVALID_ARGUMENTS", "ETH has no allowance")
        to, _, _ = self.resolve(spender)
        plan = {"token": to_checksum_address(token_address), "asset": label, "spender": to_checksum_address(to),
                "tx": {"to": token_address, "value": 0, "data": SEL["approve"] + abi_encode(["address", "uint256"], [to, 0]).hex()}}
        return self.execute(plan, "erc20_revoke")

    def tool_get_smart_account_status(self) -> dict:
        return {"accountKind": self.account_kind(self.wallet), "atomicBatch": False, "permissionTypes": []}

    def tool_get_wallet_request_status(self, requestId: Any) -> dict:
        return self.tool_get_transaction_status(txHash=requestId)
