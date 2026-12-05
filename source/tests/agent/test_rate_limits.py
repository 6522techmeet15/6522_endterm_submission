"""Rate limits (ethps.toml [rate_limits]): refused requests get 429 with Retry-After before any model runs."""

import json
import threading
from collections.abc import Iterator
from http.server import ThreadingHTTPServer
from types import SimpleNamespace

import pytest

import server
from agent_core import settings
from server_common.rate_limit import SlidingWindow
from tests.agent.test_server_origin import DEV_PAGE, TOKEN, FakeAgent, post_chat, request

class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def test_window_allows_the_limit_then_says_how_long_to_wait() -> None:
    clock = Clock()
    window = SlidingWindow(3, 60, clock)
    assert [window.allow() for _ in range(3)] == [(True, 0)] * 3
    clock.now += 20
    assert window.allow() == (False, 40)  # the oldest request leaves the window in 40 s
    clock.now += 39.5
    assert window.allow() == (False, 1)  # never "wait 0 seconds"
    clock.now += 0.5
    assert window.allow() == (True, 0)


def test_refused_requests_do_not_count() -> None:
    clock = Clock()
    window = SlidingWindow(1, 60, clock)
    assert window.allow()[0]
    for _ in range(50):
        assert not window.allow()[0]
    clock.now += 60
    assert window.allow()[0]


@pytest.mark.parametrize(("limit", "window_s"), [(0, 60), (1, 0), (-1, 60)])
def test_window_rejects_nonsense(limit: int, window_s: float) -> None:
    with pytest.raises(ValueError):
        SlidingWindow(limit, window_s)


@pytest.fixture
def chat_port(monkeypatch: pytest.MonkeyPatch) -> Iterator[int]:
    monkeypatch.setitem(settings.overrides, "rate_limits.chat_per_min", 3)
    monkeypatch.delenv("ETHPS_ALLOWED_ORIGINS", raising=False)
    monkeypatch.delenv("ETHPS_DEBUG", raising=False)
    monkeypatch.setenv("CHAT_TOKEN", TOKEN)
    monkeypatch.setattr(server, "chat_agent", FakeAgent)
    FakeAgent.calls = 0
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.ChatHandler)
    threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
    yield httpd.server_address[1]
    httpd.shutdown()
    httpd.server_close()


def test_chat_over_its_per_minute_limit_gets_429_without_a_model_run(chat_port: int) -> None:
    for _ in range(3):
        assert post_chat(chat_port, DEV_PAGE)[0].status == 200
    response, data = post_chat(chat_port, DEV_PAGE)
    assert response.status == 429
    retry_after = int(response.getheader("Retry-After") or "0")
    assert 1 <= retry_after <= 60
    assert response.getheader("Access-Control-Allow-Origin") == DEV_PAGE  # the page can read why
    message = json.loads(data)["error"]
    assert message == server.rate_limited_message(3, retry_after)
    assert "more than 3 requests" in message and f"Wait {retry_after} seconds" in message
    assert FakeAgent.calls == 3  # the refused one never reached the model


def test_requests_refused_before_the_limit_check_do_not_use_it_up(chat_port: int) -> None:
    for _ in range(5):  # a foreign page, and a wrong token, are refused first
        assert post_chat(chat_port, "https://evil.example")[0].status == 403
        assert request(chat_port, "POST", "/chat?network=sepolia", {"Content-Type": "application/json", server.TOKEN_HEADER: "wrong-token-0123456789"}, "{}")[0].status == 403
    assert post_chat(chat_port, DEV_PAGE)[0].status == 200


def test_each_server_starts_with_empty_windows(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(settings.overrides, "rate_limits.chat_per_min", 1)
    first, second = SimpleNamespace(), SimpleNamespace()  # stand-ins for two server objects
    assert server.windows_for(first, server.RATE_LIMITS)["chat"].allow()[0]
    assert not server.windows_for(first, server.RATE_LIMITS)["chat"].allow()[0]
    assert server.windows_for(second, server.RATE_LIMITS)["chat"].allow()[0]


def test_the_light_client_has_its_own_window_so_helios_never_uses_up_rpc():
    # Helios makes several requests per checked read; /rpc carries a payment's send (review of #282).
    assert server.RATE_LIMITS["light"] == "rate_limits.light_per_min"
    assert server.RATE_LIMITS["light"] != server.RATE_LIMITS["rpc"]


def test_a_method_that_is_not_a_string_is_logged_as_unknown_without_an_error():
    for body in (b'{"method": []}', b'{"method": {}}'):
        assert server._light_method(body) == "?"
        assert server._rpc_method(body) == "?"
