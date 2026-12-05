"""The page's light client (Helios) through the chat server: /light/<network>/execution and
/light/<network>/consensus/...

Helios's two nodes are reached only through this server, on the same route as /rpc; only Helios's own
reads pass.
"""

from __future__ import annotations

import json
import socket

import httpx
import pytest

from agent_core.providers.egress import DIRECT, parse_proxy_url
from server_common.light_client import (
    LIGHT_METHODS,
    LightClientRelay,
    consensus_path_allowed,
    light_client_config,
)

CONFIG = {"consensusRpc": "https://beacon.example", "executionRpc": "https://exec.example"}
ROOT = "0x" + "ab" * 32


def _relay(seen: list[httpx.Request], egress=DIRECT) -> LightClientRelay:
    def answer(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.host == "beacon.example":
            return httpx.Response(200, json={"version": "gloas", "data": {"path": request.url.path}})
        body = json.loads(request.content)
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": body["id"], "result": "0x1"})

    return LightClientRelay(CONFIG, egress, transport=httpx.MockTransport(answer))


def _closed_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_sepolia_has_a_light_client_and_anvil_has_none():
    assert light_client_config("sepolia") == {
        "consensusRpc": "https://lodestar-sepolia.chainsafe.io",
        "executionRpc": "https://rpc.sepolia.ethpandaops.io",
    }
    assert light_client_config("anvil") is None


@pytest.mark.parametrize(
    ("path", "query", "ok"),
    [
        (f"/eth/v1/beacon/light_client/bootstrap/{ROOT}", "", True),
        ("/eth/v1/beacon/light_client/updates", "start_period=1424&count=1", True),
        ("/eth/v1/beacon/light_client/updates", "count=1&start_period=1424", True),
        ("/eth/v1/beacon/light_client/finality_update", "", True),
        ("/eth/v1/beacon/light_client/optimistic_update", "", True),
        ("/eth/v1/beacon/light_client/updates", "start_period=1&count=1&x=2", False),
        ("/eth/v1/beacon/light_client/finality_update", "x=1", False),
        ("/eth/v1/beacon/light_client/bootstrap/0x12", "", False),
        ("/eth/v1/node/identity", "", False),
        ("/eth/v2/debug/beacon/states/head", "", False),
        ("/eth/v1/beacon/light_client/../../node/identity", "", False),
    ],
)
def test_only_the_light_client_data_reaches_the_beacon_node(path, query, ok):
    assert consensus_path_allowed(path, query) is ok


def test_a_beacon_read_is_passed_on_as_the_node_sent_it():
    seen: list[httpx.Request] = []
    status, body, _ = _relay(seen).consensus("/eth/v1/beacon/light_client/finality_update", "")
    assert status == 200
    assert json.loads(body)["data"]["path"] == "/eth/v1/beacon/light_client/finality_update"
    assert str(seen[0].url) == "https://beacon.example/eth/v1/beacon/light_client/finality_update"


def test_a_path_outside_the_list_never_reaches_the_beacon_node():
    seen: list[httpx.Request] = []
    status, body, _ = _relay(seen).consensus("/eth/v1/node/identity", "")
    assert status == 403 and json.loads(body)["code"] == "NOT_ALLOWED" and seen == []


def test_the_execution_node_gets_helios_reads_and_never_a_transaction():
    seen: list[httpx.Request] = []
    relay = _relay(seen)
    proof = json.dumps({"jsonrpc": "2.0", "id": 7, "method": "eth_getProof", "params": ["0xabc", [], "0x10"]})
    assert relay.execution.handle(proof.encode()).body == {"jsonrpc": "2.0", "id": 7, "result": "0x1"}
    assert seen[-1].url.host == "exec.example"
    for method in ("eth_sendRawTransaction", "eth_sendTransaction", "eth_sign", "debug_traceCall"):
        assert method not in LIGHT_METHODS
        raw = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": []}).encode()
        assert relay.execution.handle(raw).status == 403
    assert len(seen) == 1


def test_both_nodes_use_the_proxy_when_one_is_set():
    relay = LightClientRelay(CONFIG, parse_proxy_url("socks5h://127.0.0.1:9050"))
    assert relay.proxy and relay.proxy.startswith("socks5h://")
    assert relay.execution.proxy == relay.proxy
    relay.close()


def test_an_unreachable_proxy_never_falls_back_to_direct():
    """With a proxy set, nothing goes directly even when the proxy is down: the nodes never see the address."""
    relay = LightClientRelay(CONFIG, parse_proxy_url(f"socks5h://127.0.0.1:{_closed_port()}"))
    assert relay.execution._direct is None and not hasattr(relay, "_direct")
    status, _, _ = relay.consensus("/eth/v1/beacon/light_client/finality_update", "")
    assert status == 502
    raw = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "eth_chainId", "params": []}).encode()
    assert relay.execution.handle(raw).status == 502
    relay.close()


def test_the_light_route_names_the_pages_network_and_what_it_asks_for():
    import server

    assert server._light_route("/light/sepolia/execution") == ("sepolia", "execution")
    assert server._light_route("/light/sepolia/consensus/eth/v1/beacon/light_client/finality_update") == (
        "sepolia",
        "consensus/eth/v1/beacon/light_client/finality_update",
    )
    # The old paths, which named no network, and anything else are not light-client routes.
    assert server._light_route("/light/execution") is None
    assert server._light_route("/light/") is None
    assert server._light_route("/rpc") is None


def test_each_network_gets_its_own_light_client_nodes(monkeypatch):
    import server

    monkeypatch.setattr(server, "_light_relays", {})
    monkeypatch.setattr(server, "load_egress", lambda: DIRECT)
    sepolia = server.light_relay("sepolia")
    assert sepolia is not None and server.light_relay("sepolia") is sepolia  # made once per network
    assert server.light_relay("ethereum") is None  # mainnet has no light client in networks.json
    sepolia.close()
