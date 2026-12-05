"""#260: when the proxy (Tor) cannot be used, the chat server sends nothing, says so with a code the page
words for the user, and goes directly only for a request carrying the user's click."""

import json
import socket
import threading
from collections.abc import Iterator
from http.server import ThreadingHTTPServer
from typing import ClassVar

import pytest
from tests.agent.test_server_origin import DEV_PAGE, TOKEN, FakeAgent, post_chat, request

import server
from agent_core.io import AgentResult, TextOutput
from agent_core.providers import egress
from agent_core.providers.base import ModelPrivateConnectionError
from agent_core.providers.egress import EgressConfigError, check_setting
from server_common.rpc_relay import RelayReply


@pytest.fixture
def port(monkeypatch: pytest.MonkeyPatch) -> Iterator[int]:
    """The chat server on a free port, as in test_server_origin."""
    monkeypatch.delenv("ETHPS_ALLOWED_ORIGINS", raising=False)
    monkeypatch.delenv("ETHPS_DEBUG", raising=False)
    monkeypatch.delenv(egress.PROXY_ENV, raising=False)
    monkeypatch.setenv("CHAT_TOKEN", TOKEN)
    monkeypatch.setattr(server, "chat_agent", FakeAgent)
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.ChatHandler)
    threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
    yield httpd.server_address[1]
    httpd.shutdown()
    httpd.server_close()


def _closed_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Down(FakeAgent):
    async def step(self, messages, tool_choice=None, *, events=None) -> AgentResult:
        raise ModelPrivateConnectionError("OpenRouter (openrouter.ai)", "down")


class Records(FakeAgent):
    """Records whether the user's OK reached the model call, and goes directly when it did."""

    allowed: ClassVar[list[bool]] = []

    async def step(self, messages, tool_choice=None, *, events=None) -> AgentResult:
        Records.allowed.append(egress.direct_allowed())
        if egress.direct_allowed():
            egress.note_direct("OpenRouter (openrouter.ai)")
        return AgentResult(output=TextOutput(text="ok"), stop_reason="completed")


@pytest.mark.parametrize("debug", [False, True])
def test_a_message_the_proxy_could_not_send_is_503_with_a_code(port, monkeypatch, debug):
    if debug:
        monkeypatch.setenv("ETHPS_DEBUG", "true")
    monkeypatch.setattr(server, "chat_agent", Down)
    response, data = post_chat(port, DEV_PAGE)
    assert response.status == 503
    assert json.loads(data) == {"error": server.PRIVATE_CONNECTION_MESSAGE, "code": "PRIVATE_CONNECTION", "reason": "down"}


def _chat(port, **extra):
    body = json.dumps({"messages": [{"role": "user", "parts": [{"type": "text", "text": "hi"}]}], **extra})
    return request(port, "POST", "/chat?network=sepolia", {"Content-Type": "application/json", "Origin": DEV_PAGE}, body)


def test_the_users_ok_reaches_only_its_own_message(port, monkeypatch):
    monkeypatch.setattr(server, "chat_agent", Records)
    Records.allowed = []
    _, plain = _chat(port)
    _, direct = _chat(port, allowDirect=True)
    _, after = _chat(port)
    assert Records.allowed == [False, True, False]
    assert "sentDirectly" not in json.loads(plain) and "sentDirectly" not in json.loads(after)
    assert json.loads(direct)["sentDirectly"] is True


def test_allow_direct_must_be_true_or_false(port, monkeypatch):
    monkeypatch.setattr(server, "chat_agent", Records)
    response, _ = _chat(port, allowDirect="yes")
    assert response.status == 400


def test_the_page_may_send_the_ok_header_and_rpc_passes_it_on(port, monkeypatch):
    seen: list[bool] = []

    class Relay:
        def handle(self, raw, allow_direct=False):
            seen.append(allow_direct)
            return RelayReply(200, {"jsonrpc": "2.0", "id": 1, "result": "0x1"}, "200")

    monkeypatch.setattr(server, "rpc_relay", lambda _network: Relay())
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "eth_chainId", "params": []})
    headers = {"Content-Type": "application/json", "Origin": DEV_PAGE}
    request(port, "POST", "/rpc?network=sepolia", headers, body)
    request(port, "POST", "/rpc?network=sepolia", {**headers, server.ALLOW_DIRECT_HEADER: "1"}, body)
    assert seen == [False, True]
    response, _ = request(port, "OPTIONS", "/rpc", {"Origin": DEV_PAGE, "Access-Control-Request-Method": "POST"})
    assert server.ALLOW_DIRECT_HEADER in (response.getheader("Access-Control-Allow-Headers") or "")


def test_health_says_whether_the_private_connection_works(port, monkeypatch):
    def private_connection():
        return json.loads(request(port, "GET", "/health", {"Origin": DEV_PAGE})[1])["private_connection"]

    assert private_connection() == "off"
    monkeypatch.setattr(egress, "_status", None)
    monkeypatch.setenv(egress.PROXY_ENV, f"socks5h://127.0.0.1:{_closed_port()}")
    assert private_connection() == "down"
    with socket.create_server(("127.0.0.1", 0)) as listening:
        monkeypatch.setattr(egress, "_status", None)
        monkeypatch.setenv(egress.PROXY_ENV, f"socks5h://127.0.0.1:{listening.getsockname()[1]}")
        assert private_connection() == "ok"


def test_health_says_down_while_the_proxy_answers_but_cannot_reach_anything(port, monkeypatch):
    """Tor running without a working circuit: its port answers, but requests through it fail. The page must
    still show its note, or the user has no way to let wallet requests go directly."""
    def private_connection():
        return json.loads(request(port, "GET", "/health", {"Origin": DEV_PAGE})[1])["private_connection"]

    with socket.create_server(("127.0.0.1", 0)) as listening:
        proxy = f"socks5h://127.0.0.1:{listening.getsockname()[1]}"
        monkeypatch.setenv(egress.PROXY_ENV, proxy)
        assert private_connection() == "ok"
        assert egress.refused("the network relay", proxy).reason == "unreachable"
        assert private_connection() == "down"
        egress.note_sent("the network relay", None)  # this machine, or no proxy: says nothing about the proxy
        assert private_connection() == "down"
        egress.note_direct("the network relay")  # went directly with the user's OK: still not working
        assert private_connection() == "down"
        egress.note_sent("the network relay", proxy)
        assert private_connection() == "ok"


@pytest.mark.parametrize("value", ["socks5://127.0.0.1:9050", "ftp://proxy:21", "socks5h://127.0.0.1"])
def test_a_proxy_setting_that_cannot_be_used_stops_the_servers(monkeypatch, value):
    """Never "send everything directly" because of a typo."""
    monkeypatch.setenv(egress.PROXY_ENV, value)
    with pytest.raises(EgressConfigError):
        check_setting()
