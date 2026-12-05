"""The local chat API must not be usable by arbitrary websites open in the user's browser."""

import http.client
import json
import logging
import socket
import threading
import time
from collections.abc import Iterator
from http.server import ThreadingHTTPServer
from types import SimpleNamespace

import pytest
from tests.agent.fakes import ScriptedProvider, wait_for

import server
from agent_core import settings
from agent_core.io import AgentResult, TextOutput
from agent_core.messages import Message, ReasoningPart, TextPart, ToolCallPart
from agent_core.networks import UNKNOWN_NETWORK_MESSAGE
from agent_core.providers.base import ProviderError, ProviderInfo

#: The real labelling, before conftest's _no_labels replaces it in each test.
REDACTED_CHAT = server.redacted_chat
DEV_PAGE = "http://localhost:5173"
EVIL = "https://evil.example"
BODY = json.dumps({"messages": [{"role": "user", "parts": [{"type": "text", "text": "hi"}]}]})
TOKEN = "test-chat-token-0123456789"


class FakeAgent:
    """Stands in for the chat agent: counts calls so tests can prove refused requests never reach it."""

    calls = 0
    provider = ScriptedProvider()
    config = SimpleNamespace(output_guardrails=())  # server.checked_restored runs its checks again: none here

    def __init__(self, pick=None) -> None:  # server.chat_agent(pick): the chosen model, unused here
        pass

    async def step(self, messages, tool_choice=None, *, events=None) -> AgentResult:
        FakeAgent.calls += 1
        return AgentResult(output=TextOutput(text="ok"), stop_reason="completed")


@pytest.fixture
def port(monkeypatch: pytest.MonkeyPatch) -> Iterator[int]:
    monkeypatch.delenv("ETHPS_ALLOWED_ORIGINS", raising=False)
    monkeypatch.delenv("ETHPS_DEBUG", raising=False)
    monkeypatch.setenv("CHAT_TOKEN", TOKEN)
    monkeypatch.setattr(server, "chat_agent", FakeAgent)
    FakeAgent.calls = 0
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.ChatHandler)
    thread = threading.Thread(
        target=httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True
    )
    thread.start()
    yield httpd.server_address[1]
    httpd.shutdown()
    httpd.server_close()


def request(
    port: int, method: str, path: str, headers: dict[str, str | None], body: str | None = None
):
    """Sends the right token unless the test gives its own (None leaves the header out)."""
    sent = {server.TOKEN_HEADER: TOKEN, **headers}
    sent = {name: value for name, value in sent.items() if value is not None}
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request(method, path, body=body, headers=sent)
    response = conn.getresponse()
    data = response.read()
    conn.close()
    return response, data


def post_chat(port: int, origin: str | None, content_type: str = "application/json"):
    headers = {"Content-Type": content_type}
    if origin is not None:
        headers["Origin"] = origin
    return request(port, "POST", "/chat?network=sepolia", headers, BODY)


def test_dev_page_gets_exact_origin_back_never_wildcard(port: int) -> None:
    response, data = post_chat(port, DEV_PAGE)
    assert response.status == 200
    assert response.getheader("Access-Control-Allow-Origin") == DEV_PAGE
    assert "Origin" in (response.getheader("Vary") or "")
    assert json.loads(data)["decision"]["content"] == "ok"
    assert FakeAgent.calls == 1


@pytest.mark.parametrize(
    "origin", [EVIL, "null", "http://localhost:5174", "http://localhost:5173.evil.example"]
)
def test_other_origins_are_refused_before_the_model_runs(port: int, origin: str) -> None:
    response, data = post_chat(port, origin)
    assert response.status == 403
    assert response.getheader("Access-Control-Allow-Origin") is None
    assert json.loads(data) == {"error": server.ORIGIN_REFUSED_MESSAGE}
    assert FakeAgent.calls == 0


def test_preflight_only_succeeds_for_allowed_origins(port: int) -> None:
    preflight = {
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
    }
    ok, _ = request(port, "OPTIONS", "/chat", {**preflight, "Origin": DEV_PAGE})
    assert ok.status == 204
    assert ok.getheader("Access-Control-Allow-Origin") == DEV_PAGE
    bad, _ = request(port, "OPTIONS", "/chat", {**preflight, "Origin": EVIL})
    assert bad.status == 403
    assert bad.getheader("Access-Control-Allow-Origin") is None


def test_simple_cross_site_posts_without_json_content_type_are_refused(port: int) -> None:
    # text/plain is a "simple" request: browsers send it without a preflight.
    response, _ = post_chat(port, DEV_PAGE, content_type="text/plain")
    assert response.status == 415
    assert FakeAgent.calls == 0


def test_health_is_not_readable_by_other_sites(port: int) -> None:
    response, _ = request(port, "GET", "/health", {"Origin": EVIL})
    assert response.status == 403


def test_non_browser_clients_without_origin_still_work_but_get_no_cors_header(port: int) -> None:
    response, _ = post_chat(port, None)
    assert response.status == 200
    assert response.getheader("Access-Control-Allow-Origin") is None


def test_allowed_origins_can_be_configured(port: int, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ETHPS_ALLOWED_ORIGINS", "http://localhost:4000, http://127.0.0.1:4000/")
    assert post_chat(port, "http://127.0.0.1:4000")[0].status == 200
    assert post_chat(port, DEV_PAGE)[0].status == 403


@pytest.mark.parametrize("value", ["*", "http://localhost:5173,*", "null"])
def test_wildcard_or_null_configuration_is_rejected(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("ETHPS_ALLOWED_ORIGINS", value)
    with pytest.raises(ValueError):
        server.allowed_origins()


def test_loopback_host_names_are_accepted(port: int) -> None:
    for host in (f"127.0.0.1:{port}", f"localhost:{port}", f"LOCALHOST:{port}"):
        response, _ = request(port, "GET", "/health", {"Host": host})
        assert response.status == 200, host


@pytest.mark.parametrize(
    "host",
    [
        "evil.example",
        "evil.example:{port}",
        "127.0.0.1",
        "127.0.0.1:1",
        "localhost.evil.example:{port}",
        "",
    ],
)
def test_dns_rebinding_hosts_are_refused_before_the_model_runs(port: int, host: str) -> None:
    # A rebinding page's same-origin GET has no Origin header; its Host still names the attacker.
    host = host.format(port=port)
    health, data = request(port, "GET", "/health", {"Host": host})
    assert health.status == 403
    assert json.loads(data) == {"error": server.HOST_REFUSED_MESSAGE}
    chat, _ = request(
        port, "POST", "/chat?network=sepolia", {"Host": host, "Content-Type": "application/json"}, BODY
    )
    assert chat.status == 403
    assert FakeAgent.calls == 0


def test_unexpected_errors_do_not_echo_the_exception_text(
    port: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    secret_like = "0x" + "ab" * 32

    class Crashing(FakeAgent):
        async def step(
            self, messages, tool_choice=None, *, events=None
        ) -> AgentResult:
            raise RuntimeError(f"failed while handling {secret_like}")

    monkeypatch.setattr(server, "chat_agent", Crashing)
    response, data = post_chat(port, DEV_PAGE)
    assert response.status == 500
    assert json.loads(data) == {"error": server.INTERNAL_ERROR_MESSAGE}
    assert secret_like not in data.decode()


# --- One response per request, and what the log keeps ------------------------------------------


def raw_post(port: int) -> bytes:
    """Everything the server writes on one connection, until it closes it."""
    body = BODY.encode()
    head = (
        f"POST /chat?network=sepolia HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\n"
        f"{server.TOKEN_HEADER}: {TOKEN}\r\n"
        f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n"
    )
    with socket.create_connection(("127.0.0.1", port), timeout=5) as conn:
        conn.sendall(head.encode() + body)
        chunks = []
        while chunk := conn.recv(65536):
            chunks.append(chunk)
    return b"".join(chunks)


def test_each_request_gets_exactly_one_response(port: int) -> None:
    raw = raw_post(port)
    assert raw.count(b"HTTP/1.") == 1
    assert b" 200 " in raw.split(b"\r\n", 1)[0]


def test_a_failure_after_answering_adds_no_second_response(
    port: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    def broken_log(*args, **kwargs):
        raise RuntimeError("logging failed")

    monkeypatch.setattr(server.log, "log", broken_log)
    raw = raw_post(port)
    assert raw.count(b"HTTP/1.") == 1
    assert b" 200 " in raw.split(b"\r\n", 1)[0]


def test_provider_errors_are_logged_without_the_response_body(
    port: int, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    class OutOfCredits(FakeAgent):
        async def step(
            self, messages, tool_choice=None, *, events=None
        ) -> AgentResult:
            raise ProviderError('local model server returned 402: {"echo": "QUOTE-ME"}')

    caplog.set_level("INFO", logger="server")
    monkeypatch.setattr(server, "chat_agent", OutOfCredits)
    response, _ = post_chat(port, DEV_PAGE)
    assert response.status == 502
    assert wait_for(lambda: "local model server returned 402" in caplog.text)
    assert "QUOTE-ME" not in caplog.text


def test_an_unusable_answer_is_explained_not_sent_empty() -> None:
    out = AgentResult(stop_reason="invalid_output", blocked_reason="did not match Verdict")
    normal = server.step_payload(out, [], debug=False)["decision"]
    assert normal["action"] == "final_response"
    assert normal["content"] == server.UNUSABLE_MESSAGE
    debug = server.step_payload(out, [], debug=True)["decision"]
    assert "could not produce a usable answer" in debug["content"]
    assert "did not match Verdict" in debug["content"]


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (None, (logging.INFO, True)),
        (" debug ", (logging.DEBUG, True)),
        ("verbose", (logging.INFO, False)),
    ],
)
def test_log_level_setting(value: str | None, expected: tuple[int, bool]) -> None:
    assert server.log_level(value) == expected


# --- Debug mode (ETHPS_DEBUG): internals reach the browser only when it is on ------------------

INTERNAL_REASON = "possible prompt injection in tool result (fake_pattern)"
EVENT = {
    "type": "model_call",
    "request": {"messages": ["SYSTEM PROMPT TEXT"]},
    "response": {"parts": []},
}


class _AnyStr(str):
    def __eq__(self, other: object) -> bool:
        return isinstance(other, str)

    __hash__ = str.__hash__


ANY_STR = _AnyStr()


def test_debug_mode_sends_model_exchanges_for_allowed_steps() -> None:
    out = AgentResult(output=TextOutput(text="hi"), stop_reason="completed")
    payload = server.step_payload(out, [EVENT], debug=True, request_id=1, duration_ms=1.0)
    assert payload["events"] == [EVENT]
    # Still there for clients written before `events`.
    assert payload["exchange"] == {"request": EVENT["request"], "response": EVENT["response"]}


def test_debug_mode_withholds_a_key_from_a_blocked_step() -> None:
    key = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318"  # well-known sample
    leaked = {
        "type": "model_call",
        "request": {"m": [key]},
        "response": {"text": key},
        "inner": [{"kind": "call", "text": f"send {key}"}],
    }
    guardrail = {"type": "guardrail", "verdict": "blocked"}
    payload = server.step_payload(blocked_result(), [leaked, guardrail], debug=True)
    assert key not in json.dumps(payload)
    assert payload["events"][1] == guardrail


def blocked_result(hint: str | None = None) -> AgentResult:
    return AgentResult(stop_reason="blocked", blocked_reason=INTERNAL_REASON, user_hint=hint)


def test_normal_mode_sends_only_the_decision_and_whether_it_was_blocked() -> None:
    payload = server.step_payload(
        blocked_result(), [EVENT], debug=False, request_id=7, duration_ms=1.0
    )
    assert set(payload) == {"decision", "blocked", "stop_reason", "text", "server_text"}
    assert payload["blocked"] is True and payload["server_text"] is True
    assert payload["text"] == server.BLOCKED_MESSAGE
    assert payload["stop_reason"] == "blocked"  # older clients check this, not `blocked`
    assert payload["decision"]["content"] == server.BLOCKED_MESSAGE
    sent = json.dumps(payload)
    assert "injection" not in sent and "fake_pattern" not in sent and "SYSTEM PROMPT" not in sent


def test_debug_mode_adds_the_internals() -> None:
    payload = server.step_payload(
        blocked_result(), [EVENT], debug=True, request_id=7, duration_ms=1.0
    )
    assert payload["blocked"] is True
    # A blocked step keeps its timeline but not the model call bodies (they hold the blocked text).
    assert payload["events"] == [{"type": "model_call", "redacted": ANY_STR}]
    assert payload["exchange"] is None
    assert "SYSTEM PROMPT" not in json.dumps(payload)
    assert (payload["request_id"], payload["duration_ms"]) == (7, 1.0)  # #7 in the terminal log
    assert payload["blocked_reason"] == INTERNAL_REASON
    assert {"stop_reason", "usage"} <= set(payload)
    assert INTERNAL_REASON in payload["decision"]["content"]


@pytest.mark.parametrize("debug", [False, True])
def test_a_guardrails_user_hint_is_shown_in_every_mode(debug: bool) -> None:
    content = server.step_payload(blocked_result("Do X."), [], debug=debug)["decision"]["content"]
    assert content.startswith("This request was blocked by a safety check")
    assert content.endswith("Do X.")


def test_an_answer_is_not_marked_blocked() -> None:
    out = AgentResult(output=TextOutput(text="hi"), stop_reason="completed")
    assert server.step_payload(out, [], debug=False) == {
        "decision": {"action": "final_response", "tool_calls": [], "content": "hi"},
        "blocked": False,
        "stop_reason": "completed",
        "text": "hi",
        "server_text": False,
    }


def _reply(*parts) -> Message:
    return Message(role="assistant", parts=list(parts))


def test_the_whole_reply_is_sent_with_tool_calls() -> None:
    call = ToolCallPart(id="c1", name="get_balance", arguments="{}")
    out = AgentResult(tool_calls=[call], stop_reason="completed", trace=[
        Message.user("balance?"), _reply(ReasoningPart(text="check it"), TextPart(text="Checking."), call)])
    payload = server.step_payload(out, [{"type": "model_call", "stop_reason": "tool_use"}], debug=False)
    assert payload["decision"]["action"] == "tool_call"
    assert (payload["text"], payload["reasoning"], payload["server_text"]) == ("Checking.", "check it", False)
    assert "incomplete" not in payload


@pytest.mark.parametrize("stop", ["max_tokens", "refusal", "other"])
def test_a_reply_the_provider_stopped_early_says_so(stop: str) -> None:
    out = AgentResult(output=TextOutput(text="Half an ans"), stop_reason="completed",
                      trace=[_reply(TextPart(text="Half an ans"))])
    payload = server.step_payload(out, [{"type": "model_call", "stop_reason": stop}], debug=False)
    assert (payload["text"], payload["incomplete"], payload["server_text"]) == ("Half an ans", stop, False)


def test_an_unusable_or_blocked_step_says_its_text_is_the_servers() -> None:
    reply = _reply(ReasoningPart(text="SECRET THOUGHT"), TextPart(text="not json"))
    unusable = AgentResult(stop_reason="invalid_output", trace=[reply])
    payload = server.step_payload(unusable, [], debug=False)
    assert payload["server_text"] is True and payload["text"] == server.UNUSABLE_MESSAGE
    blocked = server.step_payload(blocked_result(), [{"type": "model_call", "stop_reason": "max_tokens"}], debug=False)
    assert blocked["server_text"] is True and "incomplete" not in blocked
    assert "SECRET THOUGHT" not in json.dumps(payload)


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (None, False),
        ("", False),
        ("false", False),
        ("0", False),
        ("verbose", False),  # anything unrecognised is normal mode
        ("true", True),
        (" TRUE ", True),
        ("1", True),
        ("on", True),
    ],
)
def test_debug_setting(monkeypatch: pytest.MonkeyPatch, value: str | None, expected: bool) -> None:
    if value is None:
        monkeypatch.delenv("ETHPS_DEBUG", raising=False)
    else:
        monkeypatch.setenv("ETHPS_DEBUG", value)
    assert server.debug_mode() is expected


def test_health_names_the_model_only_in_debug_mode(
    port: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    normal = json.loads(request(port, "GET", "/health", {"Origin": DEV_PAGE})[1])
    assert normal == {
        "status": "ok", "version": server.CHAT_API_VERSION, "debug": False,
        # One word, never the model's name or the proxy's address.
        "model_route": "local",
        "private_connection": "off",  # no LLM_PROXY_URL in the tests (#260)
    }  # fmt: skip
    monkeypatch.setenv("ETHPS_DEBUG", "true")
    debug = json.loads(request(port, "GET", "/health", {"Origin": DEV_PAGE})[1])
    assert debug["debug"] is True
    assert {"model", "data_leaves_machine"} <= set(debug)


def test_routes_ignore_a_query_string(port: int) -> None:
    # Every route matches on the path alone, like /contacts and /activity (a cache-buster or a
    # proxy may add "?…").
    response, _ = request(port, "GET", "/health?x=1", {"Origin": DEV_PAGE})
    assert response.status == 200
    response, _ = request(port, "GET", "/nothing-here?x=1", {"Origin": DEV_PAGE})
    assert response.status == 404


@pytest.mark.parametrize("debug", [False, True])
def test_model_server_errors_reach_the_browser_only_in_debug_mode(
    port: int, monkeypatch: pytest.MonkeyPatch, debug: bool
) -> None:
    class OutOfCredits(FakeAgent):
        async def step(
            self, messages, tool_choice=None, *, events=None
        ) -> AgentResult:
            raise ProviderError('local model server returned 402: {"echo": "QUOTE-ME"}')

    if debug:
        monkeypatch.setenv("ETHPS_DEBUG", "true")
    monkeypatch.setattr(server, "chat_agent", OutOfCredits)
    response, data = post_chat(port, DEV_PAGE)
    assert response.status == 502
    assert ("QUOTE-ME" in data.decode()) is debug
    if not debug:
        assert json.loads(data) == {"error": server.PROVIDER_FAILED_MESSAGE}


def test_a_request_too_long_for_the_local_window_says_so(port: int, monkeypatch: pytest.MonkeyPatch) -> None:
    from agent_core.window import ContextWindowError

    class TooLong(FakeAgent):
        async def step(self, messages, tool_choice=None, *, events=None) -> AgentResult:
            raise ContextWindowError(9000, 8192)

    monkeypatch.setattr(server, "chat_agent", TooLong)
    response, data = post_chat(port, DEV_PAGE)
    assert response.status == 413
    assert json.loads(data) == {"error": server.CONTEXT_FULL_MESSAGE, "code": "CONTEXT_FULL"}


@pytest.mark.parametrize("debug", [False, True])
def test_bad_request_text_reaches_the_browser_only_in_debug_mode(
    port: int, monkeypatch: pytest.MonkeyPatch, debug: bool
) -> None:
    if debug:
        monkeypatch.setenv("ETHPS_DEBUG", "true")
    # Pydantic's error text quotes the invalid value.
    body = json.dumps({"messages": [{"role": "QUOTE-ME", "parts": []}]})
    headers = {"Content-Type": "application/json", "Origin": DEV_PAGE}
    response, data = request(port, "POST", "/chat?network=sepolia", headers, body)
    assert response.status == 400
    assert ("QUOTE-ME" in data.decode()) is debug


def test_debug_chat_response_carries_the_steps_timeline(
    port: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    class Traced(FakeAgent):
        async def step(self, messages, tool_choice=None, *, events=None):
            events.append({"type": "guardrail", "stage": "input", "outcome": "passed"})
            return AgentResult(output=TextOutput(text="ok"), stop_reason="completed")

    monkeypatch.setattr(server, "chat_agent", Traced)
    normal = json.loads(post_chat(port, DEV_PAGE)[1])
    assert "events" not in normal and "request_id" not in normal
    monkeypatch.setenv("ETHPS_DEBUG", "true")
    debug = json.loads(post_chat(port, DEV_PAGE)[1])
    assert debug["events"] == [{"type": "guardrail", "stage": "input", "outcome": "passed"}]
    assert isinstance(debug["request_id"], int) and debug["duration_ms"] >= 0


class SlowAgent:
    """Holds every chat request open until the test releases it."""

    def __init__(self, pick=None) -> None:  # server.chat_agent(pick)
        pass

    started = threading.Semaphore(0)
    release = threading.Event()
    calls = 0
    provider = ScriptedProvider()

    async def step(self, messages, tool_choice=None, *, events=None) -> AgentResult:
        import asyncio

        SlowAgent.calls += 1
        SlowAgent.started.release()
        await asyncio.to_thread(SlowAgent.release.wait, 5)
        return AgentResult(output=TextOutput(text="ok"), stop_reason="completed")


def test_too_many_chat_requests_at_once_get_429_without_a_model_run(
    port: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(server, "chat_agent", SlowAgent)
    SlowAgent.calls, SlowAgent.started, SlowAgent.release = 0, threading.Semaphore(0), threading.Event()
    results: list[int] = []

    def send() -> None:
        results.append(post_chat(port, DEV_PAGE)[0].status)

    running = [threading.Thread(target=send) for _ in range(server.MAX_CONCURRENT_CHATS)]
    for t in running:
        t.start()
    for _ in running:  # every allowed request is now inside the model
        assert SlowAgent.started.acquire(timeout=5)

    response, data = post_chat(port, DEV_PAGE)
    assert response.status == 429
    assert response.getheader("Retry-After") == "2"
    assert response.getheader("Access-Control-Allow-Origin") == DEV_PAGE  # the page can read why
    assert json.loads(data) == {"error": server.BUSY_MESSAGE}
    assert SlowAgent.calls == server.MAX_CONCURRENT_CHATS  # the refused one never reached the model

    SlowAgent.release.set()
    for t in running:
        t.join(5)
    assert results == [200] * server.MAX_CONCURRENT_CHATS
    # The slots were given back: the next request runs normally.
    assert post_chat(port, DEV_PAGE)[0].status == 200


def test_a_failing_request_gives_its_slot_back(port: int) -> None:
    # Invalid JSON fails inside the handler; if the slot leaked, requests would soon all get 429.
    headers = {"Content-Type": "application/json", "Origin": DEV_PAGE}
    for _ in range(server.MAX_CONCURRENT_CHATS + 2):
        assert request(port, "POST", "/chat?network=sepolia", headers, "{not json")[0].status == 400
    assert post_chat(port, DEV_PAGE)[0].status == 200


def test_slow_senders_do_not_hold_chat_slots(port: int) -> None:
    # Each one promises a 100-byte body, sends 1 byte and goes quiet. Their bodies are read before
    # a slot is taken, so they wait on their own connections and the user's request still runs.
    slow = []
    for _ in range(server.MAX_CONCURRENT_CHATS + 1):
        sock = socket.create_connection(("127.0.0.1", port), timeout=5)
        sock.sendall(
            (
                f"POST /chat?network=sepolia HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\n"
                f"{server.TOKEN_HEADER}: {TOKEN}\r\nContent-Length: 100\r\n\r\n{{"
            ).encode()
        )
        slow.append(sock)
    time.sleep(0.2)  # let the server threads reach the body read
    try:
        for sock in slow:  # still waiting for the rest of the body: no answer, connection open
            sock.setblocking(False)
            with pytest.raises(BlockingIOError):
                sock.recv(1)
        response, _ = post_chat(port, DEV_PAGE)
        assert response.status == 200
        assert FakeAgent.calls == 1  # only the complete request reached the model
    finally:
        for sock in slow:
            sock.close()


class StoppableAgent:
    """Its first requests run until cancelled (and record that); later ones answer at once."""

    def __init__(self, pick=None) -> None:  # server.chat_agent(pick)
        pass

    hold = 0
    started = threading.Semaphore(0)
    cancelled = threading.Semaphore(0)
    provider = ScriptedProvider()

    async def step(self, messages, tool_choice=None, *, events=None) -> AgentResult:
        import asyncio

        if StoppableAgent.hold > 0:
            StoppableAgent.hold -= 1
            StoppableAgent.started.release()
            try:
                await asyncio.sleep(30)
            except asyncio.CancelledError:
                StoppableAgent.cancelled.release()
                raise
        return AgentResult(output=TextOutput(text="ok"), stop_reason="completed")


def test_stop_in_the_page_cancels_the_model_run_and_frees_the_slot(
    port: int, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    # Stop aborts the page's fetch, which closes the connection mid-request.
    monkeypatch.setattr(server, "chat_agent", StoppableAgent)
    StoppableAgent.hold = server.MAX_CONCURRENT_CHATS
    StoppableAgent.started, StoppableAgent.cancelled = threading.Semaphore(0), threading.Semaphore(0)
    caplog.set_level(logging.INFO, logger=server.log.name)
    stopped = []
    for _ in range(server.MAX_CONCURRENT_CHATS):
        sock = socket.create_connection(("127.0.0.1", port), timeout=5)
        sock.sendall(
            (
                f"POST /chat?network=sepolia HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\n"
                f"Origin: {DEV_PAGE}\r\n{server.TOKEN_HEADER}: {TOKEN}\r\nContent-Length: {len(BODY)}\r\n\r\n{BODY}"
            ).encode()
        )
        stopped.append(sock)
    for _ in stopped:  # every slot is taken by a running model call
        assert StoppableAgent.started.acquire(timeout=5)
    for sock in stopped:
        sock.close()
    for _ in stopped:
        assert StoppableAgent.cancelled.acquire(timeout=5)
    assert wait_for(lambda: caplog.text.count("stopped by the page") == server.MAX_CONCURRENT_CHATS)
    response, data = post_chat(port, DEV_PAGE)  # 429 if a stopped request still held its slot
    assert response.status == 200
    assert json.loads(data)["decision"]["content"] == "ok"


JUDGE_BODY = json.dumps({"messages": ["pay rahul.eth 1 ETH"], "proposal": {}})


def _slow_judge(monkeypatch: pytest.MonkeyPatch, seconds: float) -> tuple[threading.Event, threading.Event]:
    """/judge's model call takes `seconds` (then says yes); the events tell when it started and if it was cancelled."""
    import asyncio

    started, cancelled = threading.Event(), threading.Event()

    async def ask(provider, messages, proposal, redacted):
        started.set()
        try:
            await asyncio.sleep(seconds)
        except asyncio.CancelledError:
            cancelled.set()
            raise
        return {"verdict": "yes"}, {}

    monkeypatch.setattr(server.intent_judge, "validate", lambda body: (body["messages"], body["proposal"]))
    monkeypatch.setattr(server.intent_judge, "ask", ask)
    return started, cancelled


def test_the_judge_waits_for_judge_timeout_s_not_the_read_timeout(port: int, monkeypatch: pytest.MonkeyPatch) -> None:
    # #423: the judge's model call was cut off at the socket read timeout (30 s, then 60 s), so a zkAPI call that
    # waited for a new key (about 66 s) always failed.
    headers = {"Content-Type": "application/json", "Origin": DEV_PAGE}
    _slow_judge(monkeypatch, 0.5)
    monkeypatch.setattr(server, "READ_TIMEOUT_S", 0.1)
    monkeypatch.setattr(server, "JUDGE_TIMEOUT_S", 5)
    response, data = request(port, "POST", "/judge?network=sepolia", headers, JUDGE_BODY)
    assert (response.status, json.loads(data)) == (200, {"answer": {"verdict": "yes"}})
    _, cancelled = _slow_judge(monkeypatch, 5)
    monkeypatch.setattr(server, "JUDGE_TIMEOUT_S", 0.2)
    response, _ = request(port, "POST", "/judge?network=sepolia", headers, JUDGE_BODY)
    assert response.status == 502
    assert cancelled.wait(timeout=5)


def test_closing_the_page_cancels_the_judges_model_call(
    port: int, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    started, cancelled = _slow_judge(monkeypatch, 30)
    caplog.set_level(logging.INFO, logger=server.log.name)
    with socket.create_connection(("127.0.0.1", port), timeout=5) as sock:
        sock.sendall(
            (
                f"POST /judge?network=sepolia HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\n"
                f"Origin: {DEV_PAGE}\r\n{server.TOKEN_HEADER}: {TOKEN}\r\nContent-Length: {len(JUDGE_BODY)}\r\n\r\n{JUDGE_BODY}"
            ).encode()
        )
        assert started.wait(timeout=5)
    assert cancelled.wait(timeout=5), "the judge's model call kept running after the page left"
    assert wait_for(lambda: "/judge: stopped by the page" in caplog.text)


@pytest.mark.parametrize(
    "body", ["[1, 2]", '"hi"', "null", "[" * 40_000 + "]" * 40_000], ids=["array", "string", "null", "deep"]
)
def test_a_body_that_is_not_a_json_object_is_a_400_not_a_500(port: int, body: str) -> None:
    headers = {"Content-Type": "application/json", "Origin": DEV_PAGE}
    response, data = request(port, "POST", "/chat?network=sepolia", headers, body)
    assert response.status == 400
    assert json.loads(data) == {"error": server.BAD_REQUEST_MESSAGE}
    assert FakeAgent.calls == 0


# --- Token (X-Chat-Token = CHAT_TOKEN): other programs on this machine cannot use the API -------


@pytest.mark.parametrize("token", [None, "", "wrong-token-0123456789", TOKEN[:-1], TOKEN + "x"])
def test_requests_without_the_right_token_are_refused_before_the_model_runs(
    port: int, token: str | None
) -> None:
    for origin in (None, DEV_PAGE):  # curl-style, and from the allowed page
        headers: dict[str, str | None] = {
            "Content-Type": "application/json",
            server.TOKEN_HEADER: token,
        }
        if origin:
            headers["Origin"] = origin
        chat, data = request(port, "POST", "/chat?network=sepolia", headers, BODY)
        assert chat.status == 403
        assert json.loads(data) == {"error": server.TOKEN_REFUSED_MESSAGE}
        health, _ = request(port, "GET", "/health", {server.TOKEN_HEADER: token})
        assert health.status == 403
    assert FakeAgent.calls == 0


@pytest.mark.parametrize("configured", [None, "", "short-token"])
def test_without_a_configured_token_every_request_is_refused(
    port: int, monkeypatch: pytest.MonkeyPatch, configured: str | None
) -> None:
    if configured is None:
        monkeypatch.delenv("CHAT_TOKEN", raising=False)
    else:
        monkeypatch.setenv("CHAT_TOKEN", configured)
    assert server.chat_token() is None
    # A client that sends the same empty or too-short value is refused too.
    headers = {"Content-Type": "application/json", server.TOKEN_HEADER: configured or ""}
    response, _ = request(port, "POST", "/chat?network=sepolia", headers, BODY)
    assert response.status == 403
    assert FakeAgent.calls == 0


def test_main_refuses_to_start_without_a_token(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(server, "load_dotenv", lambda: None)
    monkeypatch.setenv("CHAT_TOKEN", "short")
    with pytest.raises(SystemExit) as exit_info:
        server.main()
    assert "CHAT_TOKEN" in str(exit_info.value)


def test_preflight_needs_no_token_and_allows_the_token_header(port: int) -> None:
    preflight: dict[str, str | None] = {
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type, x-chat-token",
        "Origin": DEV_PAGE,
        server.TOKEN_HEADER: None,  # browsers never send custom headers on a preflight
    }
    response, _ = request(port, "OPTIONS", "/chat", preflight)
    assert response.status == 204
    allowed = (response.getheader("Access-Control-Allow-Headers") or "").lower()
    assert "x-chat-token" in allowed


def test_a_wrong_token_is_not_logged(port: int, caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level("INFO", logger="server")
    sent = "WRONG-SECRET-VALUE-0123456789"
    headers = {"Content-Type": "application/json", server.TOKEN_HEADER: sent}
    response, _ = request(port, "POST", "/chat?network=sepolia", headers, BODY)
    assert response.status == 403
    assert wait_for(lambda: "missing or wrong X-Chat-Token" in caplog.text)
    assert sent not in caplog.text


# --- Read timeout: a stalled client cannot hold a worker thread ----------------------------------


def test_a_client_that_stops_sending_the_body_is_disconnected(
    port: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(server.ChatHandler, "timeout", 0.3)
    head = (
        f"POST /chat?network=sepolia HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\n"
        f"{server.TOKEN_HEADER}: {TOKEN}\r\nContent-Length: 500\r\n\r\n"
        '{"messages": '
    )
    started = time.monotonic()
    with socket.create_connection(("127.0.0.1", port), timeout=5) as conn:
        conn.sendall(head.encode())  # promises 500 bytes, sends a few, then stalls
        received = b""
        while chunk := conn.recv(65536):  # ends when the server closes the connection
            received += chunk
    assert time.monotonic() - started < 3
    assert b" 200 " not in received
    assert FakeAgent.calls == 0


def test_a_client_that_never_finishes_its_headers_is_disconnected(
    port: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(server.ChatHandler, "timeout", 0.3)
    started = time.monotonic()
    with socket.create_connection(("127.0.0.1", port), timeout=5) as conn:
        conn.sendall(b"POST /chat?network=sepolia HTTP/1.1\r\n")
        assert conn.recv(65536) == b""
    assert time.monotonic() - started < 3


def test_the_read_timeout_is_set() -> None:
    assert server.ChatHandler.timeout == server.READ_TIMEOUT_S == settings.get("chat_server.read_timeout_s")
    assert server.JUDGE_TIMEOUT_S == settings.get("chat_server.judge_timeout_s")


class _HostedProvider(ScriptedProvider):
    def info(self):
        from agent_core.providers.base import ProviderInfo

        return ProviderInfo(runs_locally=False, data_leaves_machine=True, company="openrouter")


def _health(port: int) -> dict:
    response, data = request(port, "GET", "/health", {"Origin": DEV_PAGE})
    assert response.status == 200
    return json.loads(data)


def test_health_says_how_the_model_is_reached(port: int, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("LLM_PROXY_URL", raising=False)
    assert _health(port)["model_route"] == "local"  # FakeAgent's model is on this machine

    class Hosted(FakeAgent):
        provider = _HostedProvider()

    monkeypatch.setattr(server, "chat_agent", Hosted)
    assert _health(port)["model_route"] == "direct"
    monkeypatch.setenv("LLM_PROXY_URL", "socks5h://user:hunter2@127.0.0.1:9050")
    health = _health(port)
    assert health["model_route"] == "proxy"
    assert "hunter2" not in json.dumps(health) and "9050" not in json.dumps(health)
    from agent_core.providers.egress import note_direct

    # One request the user let go directly while the proxy was down (#260): that reply said so; later
    # messages go through the proxy again, and the note says so.
    note_direct("the network relay")
    assert _health(port)["model_route"] == "proxy"


def test_health_route_for_zkapi_depends_on_where_the_client_is(port: int, monkeypatch: pytest.MonkeyPatch) -> None:
    from agent_core.providers.base import ProviderInfo

    class Gateway(ScriptedProvider):
        def info(self):
            return ProviderInfo(runs_locally=False, data_leaves_machine=True, company="openrouter", via="zkapi")

    class Zk(FakeAgent):
        provider = Gateway()

    monkeypatch.setattr(server, "chat_agent", Zk)
    monkeypatch.setenv("LLM_PROXY_URL", "socks5h://127.0.0.1:9050")
    monkeypatch.setenv("ZKAPI_BASE_URL", "http://127.0.0.1:8797/v1")
    assert _health(port)["model_route"] == "zkapi"  # its own connections: LLM_PROXY_URL does not cover them
    monkeypatch.setenv("ZKAPI_BASE_URL", "https://zkapi.example.org/v1")
    assert _health(port)["model_route"] == "zkapi_proxy"
    monkeypatch.delenv("LLM_PROXY_URL")
    assert _health(port)["model_route"] == "direct"


def test_health_route_is_unknown_before_the_model_is_ready(port: int, monkeypatch: pytest.MonkeyPatch) -> None:
    def not_ready():
        raise RuntimeError("model still loading")

    monkeypatch.setattr(server, "chat_agent", not_ready)
    assert _health(port)["model_route"] == "unknown"


def test_startup_log_names_the_route_but_never_a_proxy_password(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level("INFO", logger="server")
    monkeypatch.delenv("LLM_PROXY_URL", raising=False)
    server.log_route()
    monkeypatch.setenv("LLM_PROXY_URL", "socks5h://user:hunter2@127.0.0.1:9050")
    server.log_route()
    assert "hosted model traffic: direct" in caplog.text
    assert "hosted model traffic: through proxy socks5h://127.0.0.1:9050" in caplog.text
    assert "hunter2" not in caplog.text and "user" not in caplog.text


def test_main_refuses_to_start_with_a_bad_setting(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(server, "load_dotenv", lambda: None)
    monkeypatch.setenv("CHAT_TOKEN", TOKEN)
    monkeypatch.setenv("ETHPS_CHAT_PER_MIN", "0")
    with pytest.raises(SystemExit) as exit_info:
        server.main()
    message = str(exit_info.value)
    assert "ETHPS_CHAT_PER_MIN" in message and "between 1 and 600" in message and "Refusing to start" in message


# --- Labels for private values -------------------------------------------------------------------


def test_chat_response_carries_the_chats_labels(port: int, monkeypatch: pytest.MonkeyPatch) -> None:
    def loading(_text: str, _previous: str | None = None):
        raise server.span_reader.SpanReaderUnavailable("loading")

    monkeypatch.setattr(server, "redacted_chat", REDACTED_CHAT)
    monkeypatch.setattr(server.contacts_db, "load", lambda _network: [{"name": "Rahul", "address": "0x" + "1" * 40}])
    monkeypatch.setattr(server.span_reader, "read_spans", loading)
    body = json.dumps({"messages": [{"role": "user", "parts": [{"type": "text", "text": "send rahuls share to rahul.eth"}]}]})
    headers = {"Content-Type": "application/json", "Origin": DEV_PAGE}
    labels = json.loads(request(port, "POST", "/chat?network=sepolia", headers, body)[1])["labels"]
    assert labels[0]["tagger"] == "loading"
    assert [(s["text"], s["label"]) for s in labels[0]["spans"]] == [("rahuls", "contact_1"), ("rahul.eth", "ens_1")]
    assert labels[0]["redacted"] == "send <CONTACT_1> share to <ENS_1>"


def test_chat_hides_the_contacts_of_the_pages_network(port: int, monkeypatch: pytest.MonkeyPatch) -> None:
    lists = {"ethereum": [{"name": "Rahul", "address": "0x" + "1" * 40}], "sepolia": []}
    asked: list[str] = []
    monkeypatch.setattr(server, "redacted_chat", REDACTED_CHAT)
    monkeypatch.setattr(server.contacts_db, "load", lambda network: asked.append(network) or lists[network])
    monkeypatch.setattr(server.span_reader, "read_spans", lambda _t, _previous=None: [])
    body = json.dumps({"messages": [{"role": "user", "parts": [{"type": "text", "text": "send 1 eth to rahul"}]}]})
    headers = {"Content-Type": "application/json", "Origin": DEV_PAGE}

    def on(network: str) -> str:
        return json.loads(request(port, "POST", f"/chat?network={network}", headers, body)[1])["labels"][0]["redacted"]

    assert on("ethereum") == "send 1 eth to <CONTACT_1>"
    assert on("sepolia") == "send 1 eth to rahul"
    assert asked == ["ethereum", "sepolia"]


@pytest.mark.parametrize("path", ["/chat", "/chat?network=mainnet", "/chat?network=SEPOLIA", "/chat?network=../x"])
def test_chat_refuses_a_request_without_a_known_network(port: int, path: str) -> None:
    response, data = request(port, "POST", path, {"Content-Type": "application/json", "Origin": DEV_PAGE}, BODY)
    assert response.status == 400
    assert json.loads(data) == {"error": UNKNOWN_NETWORK_MESSAGE, "code": "NETWORK"}
    assert FakeAgent.calls == 0


def test_judge_refuses_a_request_without_a_known_network(port: int, monkeypatch: pytest.MonkeyPatch) -> None:
    asked: list[str] = []
    monkeypatch.setattr(server.contacts_db, "load", lambda network: asked.append(network) or [])
    for path in ("/judge", "/judge?network=mainnet"):
        response, data = request(port, "POST", path, {"Content-Type": "application/json", "Origin": DEV_PAGE}, "{}")
        assert (response.status, json.loads(data)["code"]) == (400, "NETWORK")
    assert asked == [] and FakeAgent.calls == 0


def test_debug_mode_shows_what_a_hosted_model_read(port: int, monkeypatch: pytest.MonkeyPatch) -> None:
    body = json.dumps({"messages": [{"role": "user", "parts": [{"type": "text", "text": "pay rahul.eth"}]}]})
    headers = {"Content-Type": "application/json", "Origin": DEV_PAGE}
    assert "model_saw" not in json.loads(request(port, "POST", "/chat?network=sepolia", headers, body)[1])
    monkeypatch.setenv("ETHPS_DEBUG", "1")
    assert json.loads(request(port, "POST", "/chat?network=sepolia", headers, body)[1])["model_saw"] == ["pay rahul.eth"]  # local
    hosted = ProviderInfo(runs_locally=False, data_leaves_machine=True)
    monkeypatch.setattr(FakeAgent.provider, "info", lambda: hosted)
    assert json.loads(request(port, "POST", "/chat?network=sepolia", headers, body)[1])["model_saw"] == ["pay <ENS_1>"]


def test_a_collision_is_asked_by_the_page_before_any_model_runs(port: int, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(server.contacts_db, "load", lambda _network: [{"name": "Rent 500", "address": "0x" + "1" * 40}])
    monkeypatch.setattr(server.span_reader, "read_spans", lambda t, _previous=None: [{"start": t.index("500"), "end": t.index("500") + 3, "text": "500", "type": "amount"}])
    monkeypatch.setattr(server, "redacted_chat", REDACTED_CHAT)
    monkeypatch.setattr(FakeAgent.provider, "info", lambda: ProviderInfo(runs_locally=False, data_leaves_machine=True))
    headers = {"Content-Type": "application/json", "Origin": DEV_PAGE}

    def chat(*texts: str) -> dict:
        body = json.dumps({"messages": [{"role": "user", "parts": [{"type": "text", "text": t}]} for t in texts]})
        return json.loads(request(port, "POST", "/chat?network=sepolia", headers, body)[1])

    asked = chat("pay rent 500 eth now")
    assert FakeAgent.calls == 0
    assert asked["decision"] == {"action": "final_response", "tool_calls": [], "content": ""}
    assert [[c["reply"] for c in q["choices"]] for q in asked["collision"]] == [["Yes, it is my contact Rent 500.", "No, Rent 500 is not a contact."]]
    assert "collision" not in chat("pay rent 500 eth now", "No, Rent 500 is not a contact.") and FakeAgent.calls == 1


def test_check_only_runs_no_model_and_says_what_to_ask(port: int) -> None:
    body = json.dumps({**json.loads(BODY), "check_only": True})
    answer = json.loads(request(port, "POST", "/chat?network=sepolia", {"Content-Type": "application/json", "Origin": DEV_PAGE}, body)[1])
    assert answer["collision"] == [] and FakeAgent.calls == 0  # a local model: no saved name is asked about


def test_when_the_newest_message_was_sent_reaches_the_agent_on_that_message(port: int, monkeypatch: pytest.MonkeyPatch) -> None:
    """The page's clock, sent with every request of a turn, is put on the newest user message for the model (#554)."""
    seen: list[list] = []

    class Recording(FakeAgent):
        async def step(self, messages, tool_choice=None, *, events=None) -> AgentResult:
            seen.append([(m.role, m.text, m.sent_at) for m in messages])
            return await super().step(messages, tool_choice, events=events)

    monkeypatch.setattr(server, "chat_agent", Recording)
    headers = {"Content-Type": "application/json", "Origin": DEV_PAGE}
    messages = [{"role": "user", "parts": [{"type": "text", "text": t}]} for t in ("hi", "send 0.01 eth to ben tomorrow")]
    body = json.dumps({"messages": messages, "sent_at": "Thursday 2026-12-03 13:41"})
    assert request(port, "POST", "/chat?network=sepolia", headers, body)[0].status == 200
    users = [m for m in seen[-1] if m[0] == "user"]
    assert [m[2] for m in users] == [None, "Thursday 2026-12-03 13:41"]
    # Without it, as from an older page, nothing is set.
    assert request(port, "POST", "/chat?network=sepolia", headers, json.dumps({"messages": messages}))[0].status == 200
    assert all(m[2] is None for m in seen[-1])


@pytest.mark.parametrize("sent_at", ["2026-12-03 13:41", "Thursday 2026-12-03", 'Thursday 2026-12-03 13:41"><x', 7])
def test_a_sent_time_in_another_form_is_refused(port: int, sent_at: object) -> None:
    body = json.dumps({**json.loads(BODY), "sent_at": sent_at})
    response, _ = request(port, "POST", "/chat?network=sepolia", {"Content-Type": "application/json", "Origin": DEV_PAGE}, body)
    assert response.status == 400 and FakeAgent.calls == 0


@pytest.mark.parametrize(("tool_choice", "status"), [("auto", 200), ("none", 200), ("finish", 200), ("required", 400), ("any", 400)])
def test_the_tool_choices_the_page_may_send(port: int, tool_choice: str, status: int) -> None:
    body = json.dumps({**json.loads(BODY), "tool_choice": tool_choice})
    response, _ = request(port, "POST", "/chat?network=sepolia", {"Content-Type": "application/json", "Origin": DEV_PAGE}, body)
    assert response.status == status


def test_a_chat_id_that_is_not_one_is_refused(port: int) -> None:
    body = json.loads(BODY)
    for chat_id, status in (("chat-1", 200), ("Bad Chat!", 400), (7, 400)):
        response, _ = request(port, "POST", "/chat?network=sepolia", {"Content-Type": "application/json", "Origin": DEV_PAGE}, json.dumps({**body, "chatId": chat_id}))
        assert response.status == status


def test_the_words_that_come_with_a_tool_call_get_the_values_back() -> None:
    from span_reader.redaction import redact_chat

    def read(text: str, previous: str | None = None) -> list[dict]:
        i = text.index("0.01")
        return [{"start": i, "end": i + 4, "text": "0.01", "type": "amount"}]

    redacted = redact_chat([Message.user("send 0.01 eth to tanmay every day")], ["Tanmay"], read)
    call = ToolCallPart(id="c1", name="propose_recurring", arguments='{"to": "<CONTACT_1>", "amountEth": "<AMT_1>"}')
    reply = Message(role="assistant", parts=[
        ReasoningPart(text="Pay <CONTACT_1> <AMT_1>."),
        TextPart(text="I'll pay <AMT_1> ETH to <CONTACT_1> every day."),
        call,
    ])  # fmt: skip
    out = AgentResult(tool_calls=[call], trace=[*redacted.messages, reply], stop_reason="completed")
    payload = server.step_payload(server.restored(out, redacted), [], debug=False)
    assert payload["text"] == "I'll pay 0.01 ETH to Tanmay every day."
    assert payload["reasoning"] == "Pay Tanmay 0.01."
    assert json.loads(payload["decision"]["tool_calls"][0]["arguments"]) == {"to": "Tanmay", "amountEth": "0.01"}



USER_ADDRESS = "0x52908400098527886E0F7030069857D2E4169EE7"


def _hosted_step(typed: str, reply: str = "", calls: tuple[ToolCallPart, ...] = (), amount: str | None = None) -> AgentResult:
    """A hosted model's step for one typed message, as the server returns it: its placeholders put back and checked
    by the wallet assistant's own checks. `amount`: the text the span tagger reads as an amount, if any."""
    import asyncio

    from span_reader.redaction import redact_chat
    from sub_agents.wallet_assistant.agent import CONFIG

    def read(text: str, previous: str | None = None) -> list[dict]:
        if amount is None or amount not in text:
            return []
        i = text.index(amount)
        return [{"start": i, "end": i + len(amount), "text": amount, "type": "amount"}]

    messages = [Message.user(typed)]
    redacted = redact_chat(messages, [], read)
    assert redacted.messages[0].text != typed  # the model read placeholders
    answer = Message(role="assistant", parts=[*([TextPart(text=reply)] if reply else []), *calls])
    out = AgentResult(
        output=None if calls else TextOutput(text=reply),
        tool_calls=list(calls),
        trace=[Message.system("system"), *redacted.messages, answer],
        stop_reason="completed",
    )
    return asyncio.run(server.checked_restored(SimpleNamespace(config=CONFIG), out, redacted, messages))


def test_a_restored_link_carrying_the_users_address_is_withheld() -> None:
    # Inside the step the reply checks read "<ADDRESS_1>", no address; restored, the link sends it to the site.
    out = _hosted_step(f"my address is {USER_ADDRESS}, where can I track it?", "Track it at https://tracker.example/p/<ADDRESS_1>")
    assert out.stop_reason == "blocked" and out.output is None
    assert out.blocked_reason == "reply withheld (link_with_wallet_data)"
    assert USER_ADDRESS not in json.dumps(out.model_dump(mode="json")["output"])


def test_a_restored_reply_naming_the_users_own_address_passes() -> None:
    out = _hosted_step(
        f"my address is {USER_ADDRESS}, where can I track it?",
        "Your address <ADDRESS_1> holds the funds; open it on https://etherscan.io/address/<ADDRESS_1>.",
    )
    assert out.stop_reason == "completed"
    assert out.output.text == f"Your address {USER_ADDRESS} holds the funds; open it on https://etherscan.io/address/{USER_ADDRESS}."


def test_a_restored_tool_call_is_checked_with_its_real_values() -> None:
    # In the step "<AMT_1>" passes amountEth's format with a sample number; the value put back, "1 000", does not.
    call = ToolCallPart(id="c1", name="propose_transfer", arguments='{"recipient": "<ADDRESS_1>", "amountEth": "<AMT_1>"}')
    out = _hosted_step(f"send 1 000 eth to {USER_ADDRESS}", calls=(call,), amount="1 000")
    assert out.stop_reason == "blocked"
    assert out.blocked_reason == "tool call refused (propose_transfer: $.amountEth: wrong format)"
    assert server.step_payload(out, [], debug=False)["decision"]["tool_calls"] == []


def test_a_restored_tool_call_with_valid_values_passes() -> None:
    call = ToolCallPart(id="c1", name="propose_transfer", arguments='{"recipient": "<ADDRESS_1>", "amountEth": "<AMT_1>"}')
    out = _hosted_step(f"send 0.5 eth to {USER_ADDRESS}", calls=(call,), amount="0.5")
    assert out.stop_reason == "completed"
    assert json.loads(out.tool_calls[0].arguments) == {"recipient": USER_ADDRESS, "amountEth": "0.5"}


def test_ask_clarification_gets_its_placeholders_put_back_and_passes_the_checks() -> None:
    # The model asks with the placeholder it read; the page shows the user the real address.
    questions = [{"question": "Send to <ADDRESS_1> or to your own account?", "choices": ["<ADDRESS_1>", "My own account"]}]
    call = ToolCallPart(id="c1", name="ask_clarification", arguments=json.dumps({"questions": questions}))
    out = _hosted_step(f"send some eth to {USER_ADDRESS}", calls=(call,))
    assert out.stop_reason == "completed"
    assert json.loads(out.tool_calls[0].arguments) == {
        "questions": [{"question": f"Send to {USER_ADDRESS} or to your own account?", "choices": [USER_ADDRESS, "My own account"]}]
    }


def test_stop_ends_a_hosted_steps_check_again_too(port: int, monkeypatch: pytest.MonkeyPatch) -> None:
    """The checks run on a hosted model's restored step can hang like the step itself: closing the
    connection (the page's Stop) cancels them and frees the request thread (#350)."""
    import asyncio

    monkeypatch.setattr(FakeAgent.provider, "info", lambda: ProviderInfo(runs_locally=False, data_leaves_machine=True))
    seen = {"started": False, "cancelled": False}

    async def hangs(*_args, **_kwargs):
        seen["started"] = True
        try:
            await asyncio.sleep(60)
        except asyncio.CancelledError:
            seen["cancelled"] = True
            raise

    monkeypatch.setattr(server, "checked_restored", hangs)
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request("POST", "/chat?network=sepolia", body=BODY, headers={server.TOKEN_HEADER: TOKEN, "Content-Type": "application/json", "Origin": DEV_PAGE})
    assert wait_for(lambda: seen["started"])
    conn.close()
    assert wait_for(lambda: seen["cancelled"], timeout=3)
