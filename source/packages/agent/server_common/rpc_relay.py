"""The chat server's network relay (POST /rpc): the page's blockchain requests, sent on through LLM_PROXY_URL.

A web page cannot choose a proxy, so the page sends the requests it makes itself (automatic payments,
phone-wallet reads) here, and this sends them to the network's node on the same route as the hosted
model (agent_core/providers/egress.py): through the proxy when LLM_PROXY_URL is set (Tor: the node
sees the exit relay's address, not the user's, and the name is looked up there), else directly. A
node on this machine (Anvil) is never proxied. When the proxy cannot be used, nothing is sent: the page gets
503 PRIVATE_CONNECTION and asks the user, who may allow the page's reads to go directly for a while
(the X-Allow-Direct header, from the page's button only; #260). That OK never covers a payment
(eth_sendRawTransaction): broadcasting from this computer's address would tie it to the transaction hash on a
public chain, so a payment waits for the private connection (``"send": true`` in the 503).

Only the methods in ALLOWED_METHODS pass: reads, and eth_sendRawTransaction for a transaction the
page already signed. This relay never signs, builds or changes a transaction; it passes the request's
fields on as they are. Requests and logs never carry an address, amount or transaction: only the
method and the outcome are logged.

MetaMask's own requests (the user's approved transfers, balances, price reads) do not come here:
MetaMask connects to its own node.
"""

from __future__ import annotations

import json
import logging
import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

import httpx

from agent_core import net_log, settings
from agent_core.networks import network
from agent_core.providers.egress import (
    PROXY_FAILURES,
    USER_AGENT,
    Egress,
    PrivateConnectionError,
    Purpose,
    describe_route,
    is_loopback,
    note_direct,
    note_sent,
    refused,
    user_names_known,
)

log = logging.getLogger(__name__)

#: What the page's automatic payments (viem) and phone-wallet reads ask for. Anything else is refused.
#: eth_getLogs: a phone wallet's event reads (a token transfer's or swap's result, approvals, limit-order
#: fills). MAX_RESPONSE_BYTES still bounds the answer.
ALLOWED_METHODS = frozenset(
    {
        "eth_chainId",
        "eth_blockNumber",
        "eth_getBalance",
        "eth_call",
        "eth_estimateGas",
        "eth_gasPrice",
        "eth_maxPriorityFeePerGas",
        "eth_feeHistory",
        "eth_getBlockByNumber",
        "eth_getTransactionCount",
        "eth_getTransactionReceipt",
        "eth_getTransactionByHash",
        "eth_getCode",
        "eth_getLogs",
        "eth_sendRawTransaction",
    }
)
SEND_METHOD = "eth_sendRawTransaction"

#: MetaMask's own node providers. The page's two-node check compares MetaMask's node with this
#: relay's, so the relay must not use the same company (cross-checked.ts).
WALLET_NODE_DOMAINS = ("infura.io", "metamask.io")

MAX_REQUEST_BYTES = (
    64_000  # a signed payment is a few hundred bytes; a batch of them a few thousand
)
MAX_RESPONSE_BYTES = 2_000_000
TIMEOUT_S = 20.0
MAX_NODE_MESSAGE = 500  # characters of a node's own error message passed back (viem reads it)

NODE_UNREACHABLE_MESSAGE = (
    "The network's node could not be reached, so nothing was sent. Check your internet connection and "
    "try again. If it keeps failing, set network.rpc_url in ethps.local.toml to another node address for "
    "this network, then restart the chat server."
)
SEND_UNKNOWN_MESSAGE = (
    "The network's node did not say whether it took the payment, so it may or may not have been sent. "
    "Check the account's activity on a block explorer before trying again."
)
NODE_BAD_REPLY_MESSAGE = (
    "The network's node sent an answer ETHPS cannot use. Try again. If it keeps failing, set "
    "network.rpc_url in ethps.local.toml to another node address for this network, then restart the "
    "chat server."
)
NOT_ALLOWED_MESSAGE = (
    "The page asked the chat server for something it does not pass on to the network, so it was "
    "refused. Reload the page and try again; if it keeps happening, report it."
)
PRIVATE_CONNECTION_MESSAGE = (
    "The private connection that hides your internet address is not working, so nothing was sent to the "
    "network. Try again in a moment, or choose to connect without hiding your address."
)
PRIVATE_SEND_MESSAGE = (
    "The private connection that hides your internet address is not working, so your payment was not sent. "
    "Payments never go without it: sent from your own address, they could be tied to you on the public chain. "
    "Try again once it works."
)
BAD_REQUEST_MESSAGE = (
    "The chat server could not read this network request. Reload the page and try again."
)


class RelayConfigError(ValueError):
    """The node address cannot be used on this route. Stops the chat server at start."""


@dataclass(frozen=True)
class RelayReply:
    """What /rpc answers: an HTTP status and a JSON body. `outcome` is for the log (no values)."""

    status: int
    body: dict[str, Any]
    outcome: str


def _refusal(status: int, code: str, message: str, outcome: str) -> RelayReply:
    return RelayReply(status, {"error": message, "code": code}, outcome)


def is_wallet_node(url: str) -> bool:
    """True for MetaMask's own node provider (Infura). The page's two-node check compares MetaMask's
    node with this relay's, so the relay never uses it."""
    host = (urlsplit(url).hostname or "").lower()
    return any(host == d or host.endswith("." + d) for d in WALLET_NODE_DOMAINS)


def node_urls(name: str, get=settings.get) -> list[str]:
    """The relay's nodes for network `name` (a key network_for checked), in the order tried.
    network.rpc_url alone when `name` is ethps.toml's network.name (the node belongs to that network only)
    and it is set: the user's node (e.g. a private-mempool RPC) is never mixed with public ones. Otherwise:
    Anvil on the local chain, else the network's public nodes in networks.json when network.use_public_rpc
    allows it. MetaMask's own Infura is skipped for public nodes when there are any, and kept (a weaker
    check) when there are none. RelayConfigError when there is no node at all."""
    configured = get("network.rpc_url") if name == get("network.name") else ""
    if configured and not is_wallet_node(configured):
        return [configured]
    if network(name).get("local"):
        return [configured or f"http://127.0.0.1:{get('ports.anvil')}"]
    urls: list[str] = []
    if get("network.use_public_rpc"):
        public = [network(name).get("publicRpcUrl", ""), *network(name).get("backupRpcUrls", [])]
        urls = list(dict.fromkeys(u for u in public if u and not is_wallet_node(u)))
    if configured:
        log.warning("network.rpc_url is MetaMask's own node provider (Infura), which the page already "
                    "compares this relay's answers with: %s.",
                    "the relay uses the public nodes instead" if urls else "the two-node check is weaker")
    if configured and not urls:
        return [configured]
    if urls:
        return urls
    raise RelayConfigError(
        "Automatic payments and phone-wallet reads need a network node that is not MetaMask's own "
        "(Infura), and none is set: put another node's address in network.rpc_url in ethps.local.toml "
        "(or set network.use_public_rpc = true), then restart the chat server."
    )


def check_route(url: str, egress: Egress) -> None:
    """A node off this machine must use https:// when a proxy is set: over http:// the proxy (for Tor,
    a stranger's exit relay) could read and change the page's transactions."""
    parts = urlsplit(url)
    if egress.proxy_for(parts.hostname) and parts.scheme.lower() != "https":
        raise RelayConfigError(
            "network.rpc_url must start with https:// when LLM_PROXY_URL is set, because over http:// "
            "the proxy (for Tor, its exit relay) could read and change your transactions. Use an https:// "
            "node address in ethps.local.toml, then restart the chat server."
        )


def parse_request(raw: bytes, allowed: frozenset[str] = ALLOWED_METHODS) -> dict[str, Any] | RelayReply:
    """The request's four JSON-RPC fields, checked; or the refusal. A batch (a JSON array) is refused."""
    try:
        body = json.loads(raw)
    except (ValueError, RecursionError):
        return _refusal(400, "BAD_REQUEST", BAD_REQUEST_MESSAGE, "400 not JSON")
    if not isinstance(body, dict):
        return _refusal(400, "BAD_REQUEST", BAD_REQUEST_MESSAGE, "400 not one request")
    method = body.get("method")
    if not isinstance(method, str) or method not in allowed:
        return _refusal(403, "NOT_ALLOWED", NOT_ALLOWED_MESSAGE, "403 method not allowed")
    params = body.get("params", [])
    request_id = body.get("id")
    if not isinstance(params, list) or (
        request_id is not None and type(request_id) not in (int, str)
    ):
        return _refusal(400, "BAD_REQUEST", BAD_REQUEST_MESSAGE, "400 bad fields")
    return {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}


def _node_error(raw: Any) -> dict[str, Any] | None:
    """A node's JSON-RPC error, kept to its code, a short message and string or plain data
    (viem reads a revert's data). None if it is not a JSON-RPC error."""
    if (
        not isinstance(raw, dict)
        or type(raw.get("code")) is not int
        or not isinstance(raw.get("message"), str)
    ):
        return None
    error: dict[str, Any] = {"code": raw["code"], "message": raw["message"][:MAX_NODE_MESSAGE]}
    data = raw.get("data")
    if isinstance(data, str | int | float | bool):
        error["data"] = data
    return error


class RpcRelay:
    """Sends checked requests to one node on one route. Thread-safe (httpx.Client is)."""

    def __init__(
        self,
        url: str,
        egress: Egress,
        *,
        transport: httpx.BaseTransport | None = None,
        allowed: frozenset[str] = ALLOWED_METHODS,
        name: str = "the network relay (/rpc",
        direct_fallback: bool = True,
        purpose: Purpose = "rpc",
    ):
        check_route(url, egress)
        self.url = url
        self.allowed = allowed
        self.name = name
        self.purpose = purpose
        self.proxy = egress.proxy_for(urlsplit(url).hostname, purpose)  # its own Tor circuit (#259)
        # trust_env=False: HTTPS_PROXY and the like in the shell cannot change the route. One fixed
        # User-Agent and no cookies, so the node cannot tell this machine from another user's.
        def client(proxy: str | None) -> httpx.Client:
            return httpx.Client(transport=transport, proxy=proxy, trust_env=False, follow_redirects=False,
                                timeout=TIMEOUT_S, headers={"User-Agent": USER_AGENT},
                                event_hooks=net_log.hooks("RPC node", describe_route(proxy), sync=True))  # fmt: skip

        self._client = client(self.proxy)
        self._direct = client(None) if self.proxy and direct_fallback else None  # when the proxy cannot be reached
        # A SOCKS proxy that was not running yet: its address is worked out again before each request (#260).
        self._egress, self._new_client = egress, client
        self._settled = self.proxy is None or user_names_known(egress.proxy_url)
        self._settle_lock = threading.Lock()

    def _settle(self) -> None:
        """A new client when the proxy's address changed, now that the proxy answers whether it takes SOCKS
        user names (egress.user_names_known)."""
        with self._settle_lock:
            proxy = self._egress.proxy_for(urlsplit(self.url).hostname, self.purpose)
            self._settled = user_names_known(self._egress.proxy_url)
            if proxy == self.proxy:
                return
            old, self.proxy, self._client = self._client, proxy, self._new_client(proxy)
        old.close()

    def close(self) -> None:
        self._client.close()
        if self._direct is not None:
            self._direct.close()

    def _read(self, client: httpx.Client, request: dict[str, Any]) -> bytes | RelayReply:
        """The node's answer, or a refusal for a bad status or an answer too large."""
        client.cookies.clear()
        with client.stream("POST", self.url, json=request) as response:
            if response.status_code != 200:
                return _refusal(502, "NODE_BAD_REPLY", NODE_BAD_REPLY_MESSAGE,
                                f"502 node answered {response.status_code}")  # fmt: skip
            body = bytearray()
            for chunk in response.iter_bytes():
                body += chunk
                if len(body) > MAX_RESPONSE_BYTES:
                    return _refusal(502, "NODE_BAD_REPLY", NODE_BAD_REPLY_MESSAGE, "502 answer too large")
            return bytes(body)

    def _send(self, request: dict[str, Any], allow_direct: bool = False) -> bytes | RelayReply:
        """Through the proxy. When it cannot be used, the request never left: PrivateConnectionError,
        or directly when the user allowed it (`allow_direct`), so a payment is never sent twice."""
        what = f"{self.name}, {urlsplit(self.url).hostname})"  # never the path: it may hold an API key
        if not self._settled:
            self._settle()
        try:
            reply = self._read(self._client, request)
        except PROXY_FAILURES:
            if self._direct is None:
                raise
            if not allow_direct:
                raise refused(what, self.proxy or "") from None
        else:
            if not is_loopback(urlsplit(self.url).hostname):  # Anvil on this machine is never proxied
                note_sent(what, self.proxy)
            return reply
        note_direct(what)
        return self._read(self._direct, request)

    def handle(self, raw: bytes, allow_direct: bool = False) -> RelayReply:
        """`allow_direct`: the user allowed the page's requests to go directly while the proxy cannot be used."""
        request = parse_request(raw, self.allowed)
        if isinstance(request, RelayReply):
            return request
        method = request["method"]
        sending = method == SEND_METHOD
        try:
            # The user's standing OK covers reads only, never a payment's broadcast (review of #267).
            body = self._send(request, allow_direct and not sending)
        except PrivateConnectionError as error:
            # Nothing reached the node. The page shows its own words and, for a read, offers the direct route.
            message = PRIVATE_SEND_MESSAGE if sending else PRIVATE_CONNECTION_MESSAGE
            reply = _refusal(503, "PRIVATE_CONNECTION", message, f"503 not sent: proxy {error.reason}")
            reply.body["reason"] = error.reason
            if sending:
                reply.body["send"] = True
            return reply
        except PROXY_FAILURES as error:
            # The request never reached the node: nothing was sent.
            return _refusal(
                502,
                "NODE_UNREACHABLE",
                NODE_UNREACHABLE_MESSAGE,
                f"502 node ({type(error).__name__})",
            )
        except httpx.HTTPError as error:
            # The request may have reached the node: a payment may have been sent.
            if sending:
                return _refusal(
                    504,
                    "SEND_UNKNOWN",
                    SEND_UNKNOWN_MESSAGE,
                    f"504 no answer ({type(error).__name__})",
                )
            return _refusal(
                502,
                "NODE_UNREACHABLE",
                NODE_UNREACHABLE_MESSAGE,
                f"502 node ({type(error).__name__})",
            )
        if isinstance(body, RelayReply):
            return body
        try:
            reply = json.loads(body)
        except (ValueError, RecursionError):
            reply = None
        if isinstance(reply, dict) and "result" in reply:
            return RelayReply(
                200, {"jsonrpc": "2.0", "id": request["id"], "result": reply["result"]}, "200"
            )
        error = _node_error(reply.get("error")) if isinstance(reply, dict) else None
        if error is not None:
            return RelayReply(
                200, {"jsonrpc": "2.0", "id": request["id"], "error": error}, "200 node error"
            )
        if sending:
            return _refusal(
                502, "SEND_UNKNOWN", SEND_UNKNOWN_MESSAGE, "502 unreadable answer to a send"
            )
        return _refusal(502, "NODE_BAD_REPLY", NODE_BAD_REPLY_MESSAGE, "502 unreadable answer")


#: Node errors that mean "busy, ask another node" (rate limits), not an answer about the chain:
#: -32005 limit exceeded (EIP-1474), -32029 (OnFinality, 1RPC), 429 (Alchemy puts it in the JSON error).
_BUSY_CODES = frozenset({-32005, -32029, 429})


def _send_rank(reply: RelayReply) -> int:
    """Which node's answer to a signed transaction the page gets: a hash (sent), then "may have been
    sent" (504 SEND_UNKNOWN: never reported as failed while a node may have broadcast it), then a node's
    own error (e.g. too little ETH), then "not sent" (busy or unreachable nodes)."""
    if "result" in reply.body:
        return 0
    if reply.body.get("code") == "SEND_UNKNOWN":
        return 1
    if reply.status == 200 and reply.body.get("error", {}).get("code") not in _BUSY_CODES:
        return 2
    return 3


class RelayList:
    """The relay over several nodes. A read goes to the first node that answers and moves on when a
    node is down or busy; a signed transaction goes to every node at once (a node that drops it
    cannot stop it), and the first node that took it answers."""

    def __init__(self, urls: list[str], egress: Egress, *, transport: httpx.BaseTransport | None = None):
        self.relays = [RpcRelay(u, egress, transport=transport) for u in urls]
        self.url, self.proxy = self.relays[0].url, self.relays[0].proxy

    def close(self) -> None:
        for r in self.relays:
            r.close()

    def handle(self, raw: bytes, allow_direct: bool = False) -> RelayReply:
        """`allow_direct`: as RpcRelay.handle (the user's OK to read directly while the proxy is down)."""
        request = parse_request(raw)
        if isinstance(request, RelayReply):
            return request
        if request["method"] == SEND_METHOD:
            with ThreadPoolExecutor(len(self.relays)) as pool:
                replies = list(pool.map(lambda r: r.handle(raw, allow_direct), self.relays))
            return min(replies, key=_send_rank)
        reply = None
        for relay in self.relays:
            reply = relay.handle(raw, allow_direct)
            if reply.status == 200 and reply.body.get("error", {}).get("code") not in _BUSY_CODES:
                return reply
        return reply  # every node was down or busy: the last one's refusal
