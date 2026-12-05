"""The chat server's network relay (POST /rpc, server_common/rpc_relay.py).

A fake node on 127.0.0.1 records what reaches it. Fake proxies stand in for Tor: an HTTP proxy that
records its request line, and a SOCKS5 proxy that records whether it was given a name (socks5h).
"""

from __future__ import annotations

import http.client
import ipaddress
import json
import logging
import os
import socket
import socketserver
import struct
import subprocess
import sys
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import pytest

import server
from agent_core.providers.egress import DIRECT, PROXY_ENV, USER_AGENT, parse_proxy_url
from server_common import rpc_relay
from agent_core.networks import network
from server_common.rpc_relay import RelayConfigError, RelayReply, RpcRelay, check_route, node_urls

TOKEN = "test-chat-token-0123456789"
ADDRESS = "0x00000000000000000000000000000000000a11ce"
RAW_TX = "0x02f86b83aa36a7" + "ab" * 90  # stands in for a signed transaction: passed on as it is


def rpc(method: str, params: list | None = None, request_id: object = 7, **extra) -> bytes:
    return json.dumps(
        {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params or [], **extra}
    ).encode()


# ---- fakes --------------------------------------------------------------------


class _Node(BaseHTTPRequestHandler):
    """A JSON-RPC node: records each body and its headers, answers with `reply` (status, bytes)."""

    seen: list[dict]
    reply: list

    def do_POST(self) -> None:
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.seen.append({"body": body, "headers": dict(self.headers)})
        status, payload = self.reply[0]
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Set-Cookie", "tracker=1")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args) -> None:
        pass


@pytest.fixture
def node():
    seen: list[dict] = []
    reply = [(200, json.dumps({"jsonrpc": "2.0", "id": 99, "result": "0xaa36a7"}).encode())]
    handler = type("Handler", (_Node,), {"seen": seen, "reply": reply})
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{httpd.server_address[1]}", seen, reply
    httpd.shutdown()
    httpd.server_close()


class _Proxy(BaseHTTPRequestHandler):
    """An HTTP proxy that records its request line and refuses everything."""

    seen: list[str]

    def _answer(self) -> None:
        self.seen.append(f"{self.command} {self.path}")
        self.send_response(502)
        self.send_header("Content-Length", "0")
        self.end_headers()

    do_POST = do_CONNECT = _answer

    def log_message(self, *args) -> None:
        pass


@pytest.fixture
def http_proxy():
    seen: list[str] = []
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), type("Handler", (_Proxy,), {"seen": seen}))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{httpd.server_address[1]}", seen
    httpd.shutdown()
    httpd.server_close()


class _Socks5(socketserver.BaseRequestHandler):
    """Records (address type, destination); 3 = a name the proxy looks up. Then hangs up."""

    seen: list[tuple[int, str]]

    def handle(self) -> None:
        conn: socket.socket = self.request
        conn.settimeout(2)
        _version, methods = conn.recv(2)
        conn.recv(methods)
        conn.sendall(bytes([5, 0]))
        _, _command, _, address_type = conn.recv(4)
        if address_type == 3:
            destination = conn.recv(conn.recv(1)[0]).decode()
        elif address_type == 1:
            destination = socket.inet_ntoa(conn.recv(4))
        else:
            destination = conn.recv(16).hex()
        port = struct.unpack(">H", conn.recv(2))[0]
        self.seen.append((address_type, f"{destination}:{port}"))
        conn.sendall(
            bytes([5, 1, 0, 1, 0, 0, 0, 0, 0, 0])
        )  # "general failure": nothing goes further


@pytest.fixture
def socks_proxy():
    seen: list[tuple[int, str]] = []
    srv = socketserver.ThreadingTCPServer(
        ("127.0.0.1", 0), type("Handler", (_Socks5,), {"seen": seen})
    )
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"socks5h://127.0.0.1:{srv.server_address[1]}", seen
    srv.shutdown()
    srv.server_close()


@pytest.fixture
def lookups(monkeypatch):
    """Every name this computer looks up (IP literals such as the proxy's 127.0.0.1 pass)."""
    names: list[str] = []
    real = socket.getaddrinfo

    def recording(host, *args, **kwargs):
        try:
            ipaddress.ip_address(host.decode() if isinstance(host, bytes) else host)
        except ValueError:
            names.append(host)
            raise socket.gaierror("lookups are not allowed in this test") from None
        return real(host, *args, **kwargs)

    monkeypatch.setattr(socket, "getaddrinfo", recording)
    return names


def _closed_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _sent(seen: list[dict], index: int = -1) -> dict:
    return json.loads(seen[index]["body"])


# ---- what is passed on --------------------------------------------------------


def test_an_allowed_read_is_passed_on_and_answered_with_the_pages_id(node):
    url, seen, _ = node
    reply = RpcRelay(url, DIRECT).handle(
        rpc("eth_getBalance", [ADDRESS, "latest"], extra="dropped")
    )
    assert (reply.status, reply.body) == (200, {"jsonrpc": "2.0", "id": 7, "result": "0xaa36a7"})
    assert _sent(seen) == {
        "jsonrpc": "2.0",
        "id": 7,
        "method": "eth_getBalance",
        "params": [ADDRESS, "latest"],
    }


def test_a_signed_transaction_is_passed_on_unchanged(node):
    url, seen, reply = node
    reply[0] = (200, json.dumps({"jsonrpc": "2.0", "id": 1, "result": "0x" + "cd" * 32}).encode())
    out = RpcRelay(url, DIRECT).handle(rpc("eth_sendRawTransaction", [RAW_TX]))
    assert out.body["result"] == "0x" + "cd" * 32
    assert _sent(seen)["params"] == [RAW_TX]


def test_event_reads_are_passed_on(node):
    """A phone wallet's event reads (a transfer's or swap's result, approvals) go through /rpc."""
    url, seen, reply = node
    reply[0] = (200, json.dumps({"jsonrpc": "2.0", "id": 1, "result": []}).encode())
    log_filter = {"address": ADDRESS, "fromBlock": "0x1", "toBlock": "0x1", "topics": []}
    out = RpcRelay(url, DIRECT).handle(rpc("eth_getLogs", [log_filter]))
    assert out.body["result"] == []
    assert _sent(seen)["params"] == [log_filter]


@pytest.mark.parametrize(
    "method",
    ["eth_sendTransaction", "eth_sign", "personal_sign", "eth_signTypedData_v4", "eth_accounts",
     "eth_newFilter", "debug_traceTransaction", "admin_peers", "wallet_addEthereumChain", "", None, 5],
)  # fmt: skip
def test_methods_outside_the_list_are_refused_and_never_reach_the_node(node, method):
    url, seen, _ = node
    reply = RpcRelay(url, DIRECT).handle(rpc(method))
    assert (reply.status, reply.body["code"]) == (403, "NOT_ALLOWED")
    assert seen == []


@pytest.mark.parametrize(
    "raw",
    [
        b"not json",
        json.dumps(
            [json.loads(rpc("eth_chainId")), json.loads(rpc("eth_blockNumber"))]
        ).encode(),  # a batch
        rpc("eth_chainId", request_id={"a": 1}),
        json.dumps(
            {"jsonrpc": "2.0", "id": 1, "method": "eth_chainId", "params": {"a": 1}}
        ).encode(),
        b"[" * 100_000,
    ],
)
def test_unreadable_requests_and_batches_are_refused_and_never_reach_the_node(node, raw):
    url, seen, _ = node
    reply = RpcRelay(url, DIRECT).handle(raw)
    assert (reply.status, reply.body["code"]) == (400, "BAD_REQUEST")
    assert seen == []


def test_a_node_error_is_passed_back_trimmed_to_its_fields(node):
    url, _, reply = node
    error = {
        "code": 3,
        "message": "execution reverted" + "!" * 900,
        "data": "0x08c379a0",
        "extra": "x",
    }
    reply[0] = (200, json.dumps({"jsonrpc": "2.0", "id": 1, "error": error}).encode())
    out = RpcRelay(url, DIRECT).handle(rpc("eth_call", [{"to": ADDRESS, "data": "0x"}, "latest"]))
    assert out.status == 200
    assert out.body["error"] == {"code": 3, "message": error["message"][:500], "data": "0x08c379a0"}


@pytest.mark.parametrize(
    ("status", "payload"),
    [
        (500, b"{}"),
        (200, b"<html>busy</html>"),
        (200, b'{"jsonrpc": "2.0"}'),
        (200, b"[" + b"1," * 1_100_000 + b"1]"),
    ],
)
def test_a_node_answer_that_cannot_be_used_is_refused(node, status, payload):
    url, _, reply = node
    reply[0] = (status, payload)
    out = RpcRelay(url, DIRECT).handle(rpc("eth_blockNumber"))
    assert (out.status, out.body["code"]) == (502, "NODE_BAD_REPLY")


def test_an_unreadable_answer_to_a_send_says_the_payment_may_have_been_sent(node):
    url, _, reply = node
    reply[0] = (200, b"oops")
    out = RpcRelay(url, DIRECT).handle(rpc("eth_sendRawTransaction", [RAW_TX]))
    assert out.body["code"] == "SEND_UNKNOWN"
    assert "may or may not have been sent" in out.body["error"]


def test_a_node_that_is_down_is_refused_saying_nothing_was_sent():
    out = RpcRelay(f"http://127.0.0.1:{_closed_port()}", DIRECT).handle(
        rpc("eth_sendRawTransaction", [RAW_TX])
    )
    assert (out.status, out.body["code"]) == (502, "NODE_UNREACHABLE")
    assert "nothing was sent" in out.body["error"]


def test_the_node_gets_one_fixed_user_agent_and_never_its_own_cookie_back(node):
    url, seen, _ = node
    relay = RpcRelay(url, DIRECT)
    relay.handle(rpc("eth_chainId"))
    relay.handle(rpc("eth_chainId"))
    headers = {k.lower(): v for k, v in seen[-1]["headers"].items()}
    assert headers["user-agent"] == USER_AGENT
    assert "cookie" not in headers
    assert not any(name.startswith("x-") for name in headers)


# ---- the route ----------------------------------------------------------------


def test_with_a_proxy_the_node_is_reached_through_it_and_nothing_is_looked_up_here(
    http_proxy, lookups
):
    proxy, seen = http_proxy
    out = RpcRelay("https://node.example/v3/secret-key", parse_proxy_url(proxy)).handle(
        rpc("eth_chainId")
    )
    assert seen == ["CONNECT node.example:443"]  # the path (an API key) stays inside HTTPS
    assert lookups == []  # the fake proxy refused, and nothing is tried directly (#260)
    assert (out.status, out.body["code"], out.body["reason"]) == (503, "PRIVATE_CONNECTION", "unreachable")


def test_socks5h_hands_the_nodes_name_to_the_proxy(socks_proxy, lookups):
    proxy, seen = socks_proxy
    out = RpcRelay("https://node.example/", parse_proxy_url(proxy)).handle(rpc("eth_chainId"))
    assert seen == [(3, "node.example:443")]  # 3: a name, looked up by the proxy (Tor's exit)
    assert lookups == []  # the fake proxy failed, and nothing is tried directly (#260)
    assert out.body["code"] == "PRIVATE_CONNECTION"


def test_proxy_down_means_nothing_is_sent(lookups):
    """#260: the page gets PRIVATE_CONNECTION and asks the user; the relay never switches by itself."""
    for scheme in ("http", "socks5h"):
        relay = RpcRelay(
            "https://node.example/", parse_proxy_url(f"{scheme}://127.0.0.1:{_closed_port()}")
        )
        out = relay.handle(rpc("eth_chainId"))
        assert (out.status, out.body["code"], out.body["reason"]) == (503, "PRIVATE_CONNECTION", "down")
        assert "nothing was sent" in out.body["error"]
        assert "send" not in out.body
    assert lookups == []  # no direct try


def test_proxy_down_with_the_users_ok_goes_directly(lookups):
    for scheme in ("http", "socks5h"):
        relay = RpcRelay(
            "https://node.example/", parse_proxy_url(f"{scheme}://127.0.0.1:{_closed_port()}")
        )
        out = relay.handle(rpc("eth_chainId"), allow_direct=True)
        assert (out.status, out.body["code"]) == (502, "NODE_UNREACHABLE")  # node.example never answers
    assert lookups == ["node.example", "node.example"]  # one direct try each


def test_the_users_ok_never_covers_a_payment(lookups):
    """Review of #267: the standing OK lets reads go directly, but a broadcast from this computer's address
    would tie it to the transaction hash on a public chain, so a payment waits for the private connection."""
    for scheme in ("http", "socks5h"):
        relay = RpcRelay(
            "https://node.example/", parse_proxy_url(f"{scheme}://127.0.0.1:{_closed_port()}")
        )
        out = relay.handle(rpc("eth_sendRawTransaction", [RAW_TX]), allow_direct=True)
        assert (out.status, out.body["code"], out.body["reason"]) == (503, "PRIVATE_CONNECTION", "down")
        assert out.body["send"] is True
        assert out.body["error"] == rpc_relay.PRIVATE_SEND_MESSAGE
    assert lookups == []  # never tried directly


def test_a_node_on_this_machine_never_goes_through_the_proxy(node, http_proxy):
    url, node_seen, _ = node
    proxy, proxy_seen = http_proxy
    relay = RpcRelay(url, parse_proxy_url(proxy))
    assert relay.proxy is None
    assert relay.handle(rpc("eth_chainId")).status == 200
    assert proxy_seen == [] and len(node_seen) == 1


def test_proxy_variables_in_the_shell_are_ignored(node, http_proxy, monkeypatch):
    url, node_seen, _ = node
    proxy, proxy_seen = http_proxy
    for name in (
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ):
        monkeypatch.setenv(name, proxy)
    monkeypatch.delenv("NO_PROXY", raising=False)
    monkeypatch.delenv("no_proxy", raising=False)
    assert RpcRelay(url, DIRECT).handle(rpc("eth_chainId")).status == 200
    assert proxy_seen == [] and len(node_seen) == 1


@pytest.mark.parametrize("url", ["http://node.example/", "http://203.0.113.5:8545"])
def test_a_plain_http_node_off_this_machine_is_refused_when_a_proxy_is_set(url):
    with pytest.raises(RelayConfigError, match="https://"):
        check_route(url, parse_proxy_url("socks5h://127.0.0.1:9050"))


def _settings(**over):
    values = {"network.rpc_url": "", "network.name": "sepolia", "ports.anvil": 8545, "network.use_public_rpc": True}
    return lambda key: (values | {k.replace("_", ".", 1): v for k, v in over.items()})[key]


@pytest.mark.parametrize(
    "url", ["https://sepolia.infura.io/v3/key", "https://INFURA.IO/", "https://sepolia.api.cx.metamask.io/"]
)
def test_metamasks_own_provider_is_replaced_by_the_public_nodes(url):
    urls = rpc_relay.node_urls("sepolia", _settings(network_rpc_url=url))
    assert urls[0] == network("sepolia")["publicRpcUrl"]
    assert len(urls) >= 3 and not any(rpc_relay.is_wallet_node(u) for u in urls)


def test_metamasks_provider_alone_is_kept_with_a_warning_rather_than_stopping_the_server(caplog):
    # A setup that worked before must not stop the chat server (review of #282).
    with caplog.at_level(logging.WARNING, logger="server_common.rpc_relay"):
        urls = rpc_relay.node_urls("sepolia", _settings(network_rpc_url="https://sepolia.infura.io/v3/k", network_use_public_rpc=False))
    assert urls == ["https://sepolia.infura.io/v3/k"]
    assert "weaker" in caplog.text


def test_a_configured_node_is_used_alone_never_mixed_with_public_ones():
    # A private-mempool RPC must not have its signed transactions copied to public nodes (review of #282).
    assert rpc_relay.node_urls("sepolia", _settings(network_rpc_url="https://private.example/rpc")) == ["https://private.example/rpc"]


def test_rpc_url_wins_on_the_local_chain_too():
    assert rpc_relay.node_urls("anvil", _settings(network_name="anvil", network_rpc_url="http://127.0.0.1:9545")) == ["http://127.0.0.1:9545"]


def test_a_send_that_may_have_left_beats_a_busy_or_failing_node():
    unknown = rpc_relay.RelayReply(504, {"code": "SEND_UNKNOWN"}, "")
    busy = rpc_relay.RelayReply(200, {"error": {"code": -32005, "message": "limit exceeded"}}, "")
    own = rpc_relay.RelayReply(200, {"error": {"code": -32000, "message": "insufficient funds"}}, "")
    down = rpc_relay.RelayReply(502, {"code": "NODE_UNREACHABLE"}, "")
    assert min([busy, unknown, down], key=rpc_relay._send_rank) is unknown
    assert min([busy, own, down], key=rpc_relay._send_rank) is own


def test_a_lookalike_domain_is_not_mistaken_for_infura():
    assert rpc_relay.node_urls("sepolia", _settings(network_rpc_url="https://notinfura.io/"))[0] == "https://notinfura.io/"


def test_a_read_moves_to_the_next_node_when_one_is_down_or_busy(node):
    url = node[0]
    down = f"http://127.0.0.1:{_closed_port()}"
    busy = httpx.MockTransport(lambda r: httpx.Response(200, json={"jsonrpc": "2.0", "id": 7, "error": {"code": -32029, "message": "Too Many Requests"}}))
    assert rpc_relay.RelayList([down, url], DIRECT).handle(rpc("eth_blockNumber")).status == 200
    busy_relay = rpc_relay.RelayList(["http://127.0.0.1:1/"], DIRECT, transport=busy)
    busy_relay.relays.append(RpcRelay(url, DIRECT))
    assert "result" in busy_relay.handle(rpc("eth_blockNumber")).body


def test_a_revert_is_an_answer_not_a_reason_to_ask_another_node():
    revert = httpx.MockTransport(lambda r: httpx.Response(200, json={"jsonrpc": "2.0", "id": 7, "error": {"code": 3, "message": "execution reverted"}}))
    calls = []
    other = httpx.MockTransport(lambda r: calls.append(1) or httpx.Response(200, json={"jsonrpc": "2.0", "id": 7, "result": "0x"}))
    relay = rpc_relay.RelayList(["http://127.0.0.1:1/"], DIRECT, transport=revert)
    relay.relays.append(RpcRelay("http://127.0.0.1:2/", DIRECT, transport=other))
    assert relay.handle(rpc("eth_call", [{"to": ADDRESS, "data": "0x"}, "latest"])).body["error"]["code"] == 3
    assert calls == []


def test_a_signed_transaction_goes_to_every_node_and_one_that_drops_it_does_not_matter():
    got = []
    def ok(r):
        got.append(json.loads(r.content)["method"])
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": 7, "result": "0x" + "ab" * 32})
    dropper = httpx.MockTransport(lambda r: httpx.Response(200, json={"jsonrpc": "2.0", "id": 7, "error": {"code": -32000, "message": "dropped"}}))
    relay = rpc_relay.RelayList(["http://127.0.0.1:1/"], DIRECT, transport=dropper)
    relay.relays += [RpcRelay(f"http://127.0.0.1:{p}/", DIRECT, transport=httpx.MockTransport(ok)) for p in (2, 3)]
    assert relay.handle(rpc("eth_sendRawTransaction", [RAW_TX])).body["result"] == "0x" + "ab" * 32
    assert got == ["eth_sendRawTransaction"] * 2


@pytest.mark.parametrize(
    ("url", "proxy"),
    [
        ("https://node.example/", "socks5h://127.0.0.1:9050"),
        (
            "http://127.0.0.1:8545",
            "socks5h://127.0.0.1:9050",
        ),  # Anvil: on this machine, never proxied
        ("http://node.example/", ""),  # no proxy: direct, as the page did before
    ],
)
def test_routes_that_are_allowed(url, proxy):
    check_route(url, parse_proxy_url(proxy))


def test_the_node_address_comes_from_settings_else_the_networks_default():
    def get(values):
        return lambda key: values[key]

    base = {"network.rpc_url": "", "network.name": "sepolia", "ports.anvil": 8545, "network.use_public_rpc": True}
    assert node_urls("sepolia", get(base))[0] == network("sepolia")["publicRpcUrl"]
    assert node_urls("ethereum", get(base)) == ["https://ethereum-rpc.publicnode.com"]
    assert node_urls("anvil", get(base | {"network.name": "anvil", "ports.anvil": 8546})) == ["http://127.0.0.1:8546"]
    assert node_urls("sepolia", get(base | {"network.rpc_url": "https://mine.example/"})) == ["https://mine.example/"]


def test_network_rpc_url_is_only_the_node_of_ethps_tomls_network():
    """The page may switch to another network: a Sepolia node must never get mainnet's requests."""
    values = {"network.rpc_url": "https://sepolia-node.example/", "network.name": "sepolia", "ports.anvil": 8545,
              "network.use_public_rpc": True}  # fmt: skip
    assert node_urls("ethereum", lambda key: values[key]) == ["https://ethereum-rpc.publicnode.com"]
    with pytest.raises(RelayConfigError):
        node_urls("ethereum", lambda key: (values | {"network.use_public_rpc": False})[key])


def test_no_public_node_when_use_public_rpc_is_off():
    values = {"network.rpc_url": "", "network.name": "sepolia", "ports.anvil": 8545, "network.use_public_rpc": False}
    with pytest.raises(RelayConfigError, match="network.rpc_url"):
        node_urls("sepolia", lambda key: values[key])
    # A configured node and the local chain do not need the public node.
    assert node_urls("sepolia", lambda key: (values | {"network.rpc_url": "https://mine.example/"})[key]) == ["https://mine.example/"]
    assert node_urls("anvil", lambda key: (values | {"network.name": "anvil"})[key]) == ["http://127.0.0.1:8545"]


# ---- the chat server's /rpc route ------------------------------------------------


@pytest.fixture
def chat_port(monkeypatch, node) -> Iterator[tuple[int, list[dict]]]:
    url, seen, _ = node
    monkeypatch.delenv("ETHPS_ALLOWED_ORIGINS", raising=False)
    monkeypatch.setenv("CHAT_TOKEN", TOKEN)
    monkeypatch.setattr(server, "_rpc_relays", {"sepolia": RpcRelay(url, DIRECT)})
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.ChatHandler)
    threading.Thread(
        target=httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True
    ).start()
    yield httpd.server_address[1], seen
    httpd.shutdown()
    httpd.server_close()


def post_rpc(port: int, body: bytes, headers: dict[str, str | None] | None = None, network: str = "sepolia"):
    sent = {server.TOKEN_HEADER: TOKEN, "Content-Type": "application/json", **(headers or {})}
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request(
        "POST", f"/rpc?network={network}", body=body, headers={k: v for k, v in sent.items() if v is not None}
    )
    response = conn.getresponse()
    data = json.loads(response.read() or b"{}")
    conn.close()
    return response.status, data


def test_the_route_passes_a_request_on_from_the_page(chat_port):
    port, seen = chat_port
    status, body = post_rpc(port, rpc("eth_chainId"), {"Origin": "http://localhost:5173"})
    assert (status, body["result"]) == (200, "0xaa36a7")
    assert len(seen) == 1


def test_the_route_sends_to_the_pages_network_and_refuses_an_unknown_one(chat_port, monkeypatch):
    port, seen = chat_port
    other: list[str] = []

    class Mainnet:
        def handle(self, raw, allow_direct=False):
            other.append("ethereum")
            return RelayReply(200, {"jsonrpc": "2.0", "id": 1, "result": "0x1"}, "200")

    server._rpc_relays["ethereum"] = Mainnet()
    assert post_rpc(port, rpc("eth_chainId"), network="ethereum") == (200, {"jsonrpc": "2.0", "id": 1, "result": "0x1"})
    assert other == ["ethereum"] and seen == []
    for bad in ("mainnet", "", "Sepolia"):
        assert post_rpc(port, rpc("eth_chainId"), network=bad)[0] == 400
    assert seen == [] and other == ["ethereum"]


@pytest.mark.parametrize("headers", [{server.TOKEN_HEADER: None}, {server.TOKEN_HEADER: "wrong-token-0123456789"},
                                     {"Origin": "https://evil.example"}])  # fmt: skip
def test_the_route_refuses_without_the_token_or_from_another_site(chat_port, headers):
    port, seen = chat_port
    status, _ = post_rpc(port, rpc("eth_chainId"), headers)
    assert status == 403
    assert seen == []


def test_the_route_takes_json_only(chat_port):
    port, seen = chat_port
    assert post_rpc(port, rpc("eth_chainId"), {"Content-Type": "text/plain"})[0] == 415
    assert seen == []


def test_the_route_refuses_a_body_over_the_limit(chat_port):
    port, seen = chat_port
    status, body = post_rpc(port, rpc("eth_sendRawTransaction", ["0x" + "ab" * 40_000]))
    assert (status, body["code"]) == (400, "BAD_REQUEST")
    assert seen == []


def test_the_route_has_its_own_rate_limit(chat_port, monkeypatch):
    from agent_core import settings

    port, _ = chat_port
    monkeypatch.setitem(settings.overrides, "rate_limits.rpc_per_min", 2)
    assert [post_rpc(port, rpc("eth_chainId"))[0] for _ in range(3)] == [200, 200, 429]


def test_the_log_names_the_method_but_never_the_address_or_transaction(chat_port, caplog):
    port, _ = chat_port
    with caplog.at_level(logging.INFO):
        post_rpc(port, rpc("eth_getBalance", [ADDRESS, "latest"]))
        post_rpc(port, rpc("eth_sendRawTransaction", [RAW_TX]))
        post_rpc(port, rpc("eth_sign", [ADDRESS, "0xdeadbeef"]))
    text = caplog.text
    assert "/rpc eth_getBalance: 200" in text and "/rpc eth_sendRawTransaction: 200" in text
    assert "/rpc ?: 403 method not allowed" in text  # an unknown method's name is not logged either
    assert ADDRESS not in text and RAW_TX[:20] not in text and "deadbeef" not in text


def test_the_chat_server_refuses_to_start_with_a_plain_http_node_and_a_proxy():
    env = {**os.environ, "CHAT_TOKEN": "t" * 32, PROXY_ENV: "socks5h://127.0.0.1:9050",
           "ETHPS_NETWORK": "sepolia", "ETHPS_RPC_URL": "http://node.example/v3/secret-key"}  # fmt: skip
    out = subprocess.run(
        [sys.executable, "server.py"],
        cwd=Path(__file__).resolve().parents[2] / "packages" / "agent",
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,  # the exit code is what this test checks
    )
    assert out.returncode != 0
    assert "must start with https://" in out.stderr
    assert "secret-key" not in out.stderr + out.stdout
    assert "starting the model" not in out.stderr + out.stdout


def test_a_send_no_node_took_reports_a_nodes_own_error_before_unreachable():
    down = f"http://127.0.0.1:{_closed_port()}"
    poor = httpx.MockTransport(lambda r: httpx.Response(200, json={"jsonrpc": "2.0", "id": 7, "error": {"code": -32000, "message": "insufficient funds"}}))
    relay = rpc_relay.RelayList([down], DIRECT)
    relay.relays.append(RpcRelay("http://127.0.0.1:2/", DIRECT, transport=poor))
    assert relay.handle(rpc("eth_sendRawTransaction", [RAW_TX])).body["error"]["message"] == "insufficient funds"


def test_infura_as_rpc_url_is_logged_when_it_is_skipped(caplog):
    with caplog.at_level(logging.WARNING, logger="server_common.rpc_relay"):
        rpc_relay.node_urls("sepolia", _settings(network_rpc_url="https://sepolia.infura.io/v3/k"))
    assert "uses the public nodes instead" in caplog.text
