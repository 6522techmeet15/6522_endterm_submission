"""Separate Tor circuits (#259): each kind of traffic gets its own SOCKS user name on a socks5h proxy."""

import asyncio
import socket
import socketserver
import struct
import threading

import httpx
import httpx2
import pytest

from agent_core.providers import egress
from agent_core.providers.anthropic_llm import AnthropicProvider
from agent_core.providers.egress import (
    DIRECT,
    Egress,
    accepts_user_names,
    describe_route,
    isolated,
    parse_proxy_url,
)
from agent_core.providers.http_model import HttpModelProvider
from server_common import rpc_relay
from server_common.rpc_relay import RpcRelay

TOR = "socks5h://127.0.0.1:9050"


@pytest.fixture
def takes_user_names(monkeypatch):
    monkeypatch.setattr(egress, "accepts_user_names", lambda host, port: True)


@pytest.fixture
def real_probe(monkeypatch):
    """The real accepts_user_names (conftest replaces it), with nothing remembered yet."""
    monkeypatch.setattr(egress, "accepts_user_names", accepts_user_names)
    monkeypatch.setattr(egress, "_user_names", {})


def _exact(conn: socket.socket, size: int) -> bytes:
    data = b""
    while len(data) < size:
        chunk = conn.recv(size - len(data))
        if not chunk:
            raise ConnectionError("closed")
        data += chunk
    return data


class _Socks5(socketserver.BaseRequestHandler):
    """A SOCKS5 proxy that takes a user name and password (like Tor) or only none (like ssh -D), records
    the user names and greetings, and answers every request itself with "ok"."""

    takes_names: bool
    users: list[str]
    greetings: list[bytes]

    def handle(self) -> None:
        conn: socket.socket = self.request
        conn.settimeout(2)
        try:
            _version, count = _exact(conn, 2)
            offered = _exact(conn, count)
            self.greetings.append(offered)
            if self.takes_names and 2 in offered:
                conn.sendall(bytes([5, 2]))
                _, size = _exact(conn, 2)
                user = _exact(conn, size).decode()
                _exact(conn, _exact(conn, 1)[0])  # the password
                self.users.append(user)
                conn.sendall(bytes([1, 0]))
            elif 0 in offered:
                conn.sendall(bytes([5, 0]))
                self.users.append("")
            else:
                conn.sendall(bytes([5, 0xFF]))
                return
            _, _command, _, address_type = _exact(conn, 4)
            _exact(conn, {1: 4, 4: 16}.get(address_type) or _exact(conn, 1)[0])
            _exact(conn, 2)
            conn.sendall(bytes([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
            request = b""
            while b"\r\n\r\n" not in request:
                request += conn.recv(4096)
            conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
        except (ConnectionError, TimeoutError, struct.error, ValueError):
            return


def _proxy(takes_names: bool, port: int = 0):
    users: list[str] = []
    greetings: list[bytes] = []
    handler = type("Handler", (_Socks5,), {"takes_names": takes_names, "users": users, "greetings": greetings})
    server = socketserver.ThreadingTCPServer(("127.0.0.1", port), handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"socks5h://127.0.0.1:{server.server_address[1]}", users, greetings


@pytest.fixture
def tor_like():
    server, url, users, greetings = _proxy(takes_names=True)
    yield url, users, greetings
    server.shutdown()
    server.server_close()


@pytest.fixture
def no_names():
    server, url, users, greetings = _proxy(takes_names=False)
    yield url, users, greetings
    server.shutdown()
    server.server_close()


def _closed_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# ---- the user name each kind of traffic gets


def test_each_kind_of_traffic_gets_its_own_user_name(takes_user_names):
    names = {purpose: isolated(TOR, purpose) for purpose in ("model", "rpc", "explorer", "reader")}
    assert names == {
        "model": "socks5h://ethps-model:ethps@127.0.0.1:9050",
        "rpc": "socks5h://ethps-rpc:ethps@127.0.0.1:9050",
        "explorer": "socks5h://ethps-explorer:ethps@127.0.0.1:9050",
        "reader": "socks5h://ethps-reader:ethps@127.0.0.1:9050",
    }
    assert isolated("socks5h://[::1]:9050", "rpc") == "socks5h://ethps-rpc:ethps@[::1]:9050"


@pytest.mark.parametrize("proxy", [
    "http://proxy.example:3128",
    "https://proxy.example:443",
    "socks5h://me:my-login@proxy.example:1080",  # the user's own login is never replaced
])
def test_other_proxies_and_the_users_own_login_are_left_alone(takes_user_names, proxy):
    assert isolated(proxy, "model") == proxy


@pytest.mark.parametrize("proxy", ["socks5h://proxy.example:1080", "socks5h://192.0.2.7:1080"])
def test_a_proxy_on_another_machine_never_sees_the_user_names(monkeypatch, proxy):
    """Its operator would see which connection is the model, the wallet or the reader (review of #264)."""
    asked = []
    monkeypatch.setattr(egress, "accepts_user_names", lambda host, port: asked.append(host) or True)
    assert isolated(proxy, "model") == proxy
    assert asked == []  # not even asked


def test_a_proxy_that_takes_no_user_name_gets_the_plain_address(monkeypatch):
    monkeypatch.setattr(egress, "accepts_user_names", lambda host, port: False)
    assert isolated(TOR, "model") == TOR


def test_a_proxy_that_cannot_be_asked_yet_still_gets_the_name(monkeypatch):
    """#260: nothing goes out until it answers, so a client made before Tor started keeps its own circuit."""
    monkeypatch.setattr(egress, "accepts_user_names", lambda host, port: None)
    assert isolated(TOR, "model") == "socks5h://ethps-model:ethps@127.0.0.1:9050"


def test_proxy_for_names_the_purpose_and_never_proxies_this_machine(takes_user_names):
    route = parse_proxy_url(TOR)
    assert route.proxy_for("openrouter.ai", "model") == "socks5h://ethps-model:ethps@127.0.0.1:9050"
    assert route.proxy_for("openrouter.ai") == TOR  # no purpose: the setting as it is
    assert route.proxy_for("127.0.0.1", "rpc") is None
    assert DIRECT.proxy_for("openrouter.ai", "model") is None


def test_logs_never_show_the_user_name(takes_user_names):
    named = isolated(TOR, "rpc")
    assert describe_route(named) == "through proxy socks5h://127.0.0.1:9050"
    assert Egress(proxy_url=named).describe() == "through proxy socks5h://127.0.0.1:9050"


def test_the_named_address_is_a_valid_setting_for_the_document_reader_worker(takes_user_names):
    named = isolated(TOR, "reader")
    assert parse_proxy_url(named).proxy_url == named


# ---- asking the proxy


def test_a_tor_like_proxy_is_asked_once(real_probe, tor_like):
    url, _users, greetings = tor_like
    route = parse_proxy_url(url)
    assert route.proxy_for("node.example", "rpc").startswith("socks5h://ethps-rpc:ethps@")
    assert route.proxy_for("openrouter.ai", "model").startswith("socks5h://ethps-model:ethps@")
    assert greetings == [bytes([2])]  # one greeting, offering only a user name and password


def test_a_proxy_that_takes_no_user_name_keeps_working_as_before(real_probe, no_names):
    url, users, _greetings = no_names
    proxy = parse_proxy_url(url).proxy_for("node.example", "rpc")
    assert proxy == url
    with httpx.Client(proxy=proxy, trust_env=False) as client:
        assert client.get("http://node.example/").text == "ok"
    assert users == [""]


def test_a_proxy_that_cannot_be_reached_is_asked_again_later(real_probe):
    port = _closed_port()
    assert accepts_user_names("127.0.0.1", port) is None
    assert ("127.0.0.1", port) not in egress._user_names


# ---- the user name reaches the proxy


@pytest.mark.parametrize("library", [httpx, httpx2])  # httpx2: the Anthropic SDK's copy
def test_the_user_name_reaches_the_proxy(real_probe, tor_like, library):
    url, users, _greetings = tor_like
    route = parse_proxy_url(url)
    for purpose in ("model", "rpc", "reader"):
        with library.Client(proxy=route.proxy_for("site.example", purpose), trust_env=False) as client:
            assert client.get("http://site.example/").text == "ok"
    assert users == ["ethps-model", "ethps-rpc", "ethps-reader"]


@pytest.fixture
def started_later(real_probe):
    """A proxy that takes no user name (ssh -D) on a port where nothing listens yet: `start()` starts it."""
    port = _closed_port()
    running = []

    def start():
        server, _url, users, _greetings = _proxy(takes_names=False, port=port)
        running.append(server)
        return users

    yield f"socks5h://127.0.0.1:{port}", start
    for server in running:
        server.shutdown()
        server.server_close()


def test_the_model_works_once_a_proxy_without_user_names_starts_after_it(started_later):
    """#260: the client made while the proxy was down got a user name; it must not keep it once the proxy answers."""
    url, start = started_later
    model = HttpModelProvider("http://openrouter.example/api/v1", "m", "openai", 0, egress=parse_proxy_url(url))
    assert model._proxy.startswith("socks5h://ethps-model:")
    users = start()
    response = asyncio.run(model._send("/chat/completions", {}))
    assert response.text == "ok"
    assert model._proxy == url and users == [""]


def test_the_relay_works_once_a_proxy_without_user_names_starts_after_it(started_later, monkeypatch):
    url, start = started_later
    monkeypatch.setattr(rpc_relay, "check_route", lambda url, egress: None)  # the fake proxy speaks plain http
    relay = RpcRelay("http://node.example/", parse_proxy_url(url))
    assert relay.proxy.startswith("socks5h://ethps-rpc:")
    users = start()
    assert relay._send({"jsonrpc": "2.0", "id": 1, "method": "eth_chainId", "params": []}) == b"ok"
    assert relay.proxy == url and users == [""]


def test_the_anthropic_client_is_made_again_once_a_proxy_without_user_names_starts(started_later):
    url, start = started_later
    provider = AnthropicProvider("claude", "key", egress=parse_proxy_url(url))
    assert provider._address.startswith("socks5h://ethps-model:")
    first = provider._client
    start()
    asyncio.run(provider._settle())
    assert provider._address == url and provider._client is not first


def test_a_client_made_after_the_proxy_answered_asks_nothing_more(real_probe, tor_like):
    url, _users, greetings = tor_like
    relay = RpcRelay("https://node.example/", parse_proxy_url(url))
    assert relay._settled and greetings == [bytes([2])]


def test_the_relay_and_the_model_use_their_own_circuits(takes_user_names):
    route = parse_proxy_url(TOR)
    assert RpcRelay("https://node.example/", route).proxy == "socks5h://ethps-rpc:ethps@127.0.0.1:9050"
    model = HttpModelProvider("https://openrouter.ai/api/v1", "m", "openai", 0, egress=route)
    assert model._proxy == "socks5h://ethps-model:ethps@127.0.0.1:9050"
    # Etherscan lookups name the user's own address: their own circuit too (review of #264).
    from server_common.explorer import Etherscan

    assert Etherscan("key", 1, route).proxy == "socks5h://ethps-explorer:ethps@127.0.0.1:9050"


def test_the_light_client_has_its_own_circuit_for_both_of_its_nodes(takes_user_names):
    # Its nodes see the user's proofs: they must not share a circuit with /rpc or the model.
    from server_common.light_client import LightClientRelay

    light = LightClientRelay({"executionRpc": "https://exec.example/", "consensusRpc": "https://beacon.example/"}, parse_proxy_url(TOR))
    assert light.proxy == light.execution.proxy == "socks5h://ethps-light:ethps@127.0.0.1:9050"
    assert light.execution._direct is None  # never directly, even when Tor is down


# ---- block pages and fresh circuits (found testing over real Tor)

@pytest.mark.parametrize(("status", "headers", "api", "refused"), [
    (403, {"cf-mitigated": "challenge", "content-type": "text/html"}, False, True),   # Cloudflare (Medium)
    (429, {"server": "Vercel", "content-type": "text/html"}, False, True),            # Vercel checkpoint (CoinDesk)
    (403, {"content-type": "text/html; charset=UTF-8"}, True, True),                  # Google's robot page for an API
    (403, {"content-type": "text/html"}, False, False),                               # a site's own 403 page
    (403, {"content-type": "application/json"}, True, False),                         # an API's own error (bad key)
    (200, {"server": "cloudflare"}, False, False),                                    # a page served by Cloudflare
    (429, {"server": "cloudflare", "content-type": "application/json"}, True, False), # OpenRouter's own rate limit
    (403, {"server": "cloudflare", "content-type": "application/json"}, False, False),# a JSON refusal, not a block page
])
def test_exit_refused_tells_a_block_page_from_an_answer(status, headers, api, refused):
    assert egress.exit_refused(status, headers, api=api) is refused


def test_a_fresh_circuit_keeps_the_purpose_and_changes_the_user_name():
    first = "socks5h://ethps-model:ethps@127.0.0.1:9050"
    a, b = egress.fresh_circuit(first), egress.fresh_circuit(first)
    assert a.startswith("socks5h://ethps-model-") and a.endswith(":ethps@127.0.0.1:9050")
    assert len({first, a, b}) == 3
    assert egress.fresh_circuit("socks5h://127.0.0.1:9050") == "socks5h://127.0.0.1:9050"  # not ours: unchanged
    assert egress.fresh_circuit("socks5h://me:pw@proxy.example:1080") == "socks5h://me:pw@proxy.example:1080"
