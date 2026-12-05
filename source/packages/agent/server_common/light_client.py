"""The page's light client (Helios) through this server: POST /light/execution, GET /light/consensus/...

Helios runs in the page (WebAssembly), but a web page cannot choose a proxy. So the page points Helios at
these two routes, and this server sends its requests on to the network's two light-client nodes
(networks.json `lightClient`) on the same route as /rpc (LLM_PROXY_URL when set). Unlike /rpc it never falls back to a direct
connection: with a proxy set, a node that cannot be reached through it gets no request, so the nodes
never see the user's address. The page cannot reach them at all (its connect-src is the chat server).

Only what Helios asks for passes: read methods on the execution node (never a transaction), and the
light-client data on the beacon node. Helios checks every answer itself (sync committee signatures,
Merkle proofs), so this relay adds no trust; it only hides the user's address.
"""

from __future__ import annotations

import json
import re
from typing import Any
from urllib.parse import urlsplit

import httpx

from agent_core import net_log
from agent_core.networks import network
from agent_core.providers.egress import (
    USER_AGENT,
    Egress,
    describe_route,
    note_sent,
)
from server_common.rpc_relay import TIMEOUT_S, RpcRelay, check_route

#: What Helios asks the execution node for: proofs and blocks to check its answers against. Reads only.
LIGHT_METHODS = frozenset(
    {
        "eth_chainId",
        "eth_blockNumber",
        "eth_getProof",
        "eth_getBlockByHash",
        "eth_getBlockByNumber",
        "eth_getCode",
        "eth_getStorageAt",
        "eth_createAccessList",
        "eth_getTransactionReceipt",
        "eth_getBlockReceipts",
        "eth_getLogs",
    }
)

#: The beacon node's light-client data, the only paths Helios reads (bootstrap from its checkpoint).
CONSENSUS_PATH = re.compile(
    r"/eth/v1/beacon/light_client/(?:bootstrap/0x[0-9a-fA-F]{64}|updates|finality_update|optimistic_update)"
)
#: updates?start_period=N&count=M, in either order, and nothing else.
_UPDATES_QUERY = re.compile(r"(?:start_period=\d{1,12}&count=\d{1,3}|count=\d{1,3}&start_period=\d{1,12})")

#: A sync committee period's updates are large (512 public keys each); a few periods fit.
MAX_CONSENSUS_BYTES = 8_000_000

NOT_ALLOWED_MESSAGE = (
    "The chat server passes only the light client's own reads on to the beacon node. Reload the page; "
    "if it keeps happening, update ETHPS."
)
NODE_FAILED_MESSAGE = (
    "The light client's node could not be reached or gave no usable answer. Payment checks use the chat "
    "server's network node meanwhile; nothing needs doing."
)


def light_client_config(key: str) -> dict[str, str] | None:
    """networks.json `lightClient` for this network: {consensusRpc, executionRpc}, or None."""
    config = network(key).get("lightClient")
    return config if isinstance(config, dict) else None


def consensus_path_allowed(path: str, query: str) -> bool:
    if not CONSENSUS_PATH.fullmatch(path):
        return False
    if path.endswith("/updates"):
        return bool(_UPDATES_QUERY.fullmatch(query))
    return query == ""


class LightClientRelay:
    """Helios's two nodes on the blockchain nodes' route. Thread-safe (httpx.Client is)."""

    def __init__(
        self,
        config: dict[str, str],
        egress: Egress,
        *,
        transport: httpx.BaseTransport | None = None,
    ):
        self.execution = RpcRelay(
            config["executionRpc"],
            egress,
            transport=transport,
            allowed=LIGHT_METHODS,
            name="the light client's execution node (/light/execution",
            direct_fallback=False,
            # Its own Tor circuit: the light-client nodes cannot link its proofs to /rpc's reads or the model's.
            purpose="light",
        )
        self.consensus_url = config["consensusRpc"].rstrip("/")
        check_route(self.consensus_url, egress)
        self.proxy = egress.proxy_for(urlsplit(self.consensus_url).hostname, "light")

        def client(proxy: str | None) -> httpx.Client:
            return httpx.Client(transport=transport, proxy=proxy, trust_env=False, follow_redirects=False,
                                timeout=TIMEOUT_S, headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
                                event_hooks=net_log.hooks("Light client node", describe_route(proxy), sync=True, bodies=False))  # fmt: skip

        self._client = client(self.proxy)

    def close(self) -> None:
        self.execution.close()
        self._client.close()

    def _get(self, client: httpx.Client, url: str) -> tuple[int, bytes, str]:
        client.cookies.clear()
        with client.stream("GET", url) as response:
            body = bytearray()
            for chunk in response.iter_bytes():
                body += chunk
                if len(body) > MAX_CONSENSUS_BYTES:
                    return 502, _error(NODE_FAILED_MESSAGE, "NODE_BAD_REPLY"), "502 answer too large"
            if response.status_code in (200, 404):  # 404: no data for that root or period; Helios asks again
                return response.status_code, bytes(body), str(response.status_code)
            return 502, _error(NODE_FAILED_MESSAGE, "NODE_BAD_REPLY"), f"502 node answered {response.status_code}"

    def consensus(self, path: str, query: str) -> tuple[int, bytes, str]:
        """(status, JSON body, outcome for the log) for one GET of Helios's beacon node."""
        if not consensus_path_allowed(path, query):
            return 403, _error(NOT_ALLOWED_MESSAGE, "NOT_ALLOWED"), "403 path not allowed"
        url = self.consensus_url + path + (f"?{query}" if query else "")
        what = f"the light client's beacon node (/light/consensus, {urlsplit(self.consensus_url).hostname})"
        try:
            reply = self._get(self._client, url)
            note_sent(what, self.proxy)
            return reply
        except httpx.HTTPError as error:
            return 502, _error(NODE_FAILED_MESSAGE, "NODE_UNREACHABLE"), f"502 node ({type(error).__name__})"


def _error(message: str, code: str) -> bytes:
    body: dict[str, Any] = {"error": message, "code": code}
    return json.dumps(body).encode()
