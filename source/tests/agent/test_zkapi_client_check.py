"""Is the zkAPI client there, and what does it serve? (agent_core/providers/zkapi.py, #200) Real local servers,
no mocks."""

import threading
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer

import pytest

from agent_core.providers import zkapi as probe


def _serve(status: int, body: bytes, content_type: str) -> tuple[str, Callable[[], None]]:
    """A local server that answers every GET like this; returns (base_url, stop)."""

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args: object) -> None:
            pass

    httpd = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    def stop() -> None:
        httpd.shutdown()
        httpd.server_close()

    return f"http://127.0.0.1:{httpd.server_port}/v1", stop


@pytest.mark.parametrize(
    ("status", "body", "content_type", "expected"),
    [
        (200, b'{"object": "list", "data": [{"id": "local/mock-model"}]}', "application/json", "ok"),
        (200, b"<html>a Docker container</html>", "text/html", "wrong"),
        (200, b'{"models": []}', "application/json", "wrong"),
        (200, b"[1, 2]", "application/json", "wrong"),
        (404, b"{}", "application/json", "wrong"),
    ],
)
def test_the_check_tells_an_openai_server_from_something_else(status: int, body: bytes, content_type: str, expected: str) -> None:
    base_url, stop = _serve(status, body, content_type)
    try:
        assert probe.check_client(base_url).status == expected
    finally:
        stop()


def test_the_check_reads_the_ids_the_client_serves() -> None:
    body = b'{"data": [{"id": "anthropic/claude-haiku-5.5"}, {"id": 3}, "x", {"id": "meta/llama-5"}]}'
    base_url, stop = _serve(200, body, "application/json")
    try:
        assert probe.check_client(base_url) == probe.ClientCheck("ok", ("anthropic/claude-haiku-5.5", "meta/llama-5"))
    finally:
        stop()


def test_the_check_says_unreachable_when_nothing_listens() -> None:
    base_url, stop = _serve(200, b"{}", "application/json")
    stop()
    assert probe.check_client(base_url).status == "unreachable"


def test_health_reports_the_client_only_for_zkapi(monkeypatch: pytest.MonkeyPatch) -> None:
    base_url, stop = _serve(200, b"<html></html>", "text/html")
    try:
        monkeypatch.setenv("LLM_PROVIDER", "zkapi")
        monkeypatch.setenv("ZKAPI_BASE_URL", base_url)
        monkeypatch.setenv("ZKAPI_FALLBACK", "local")
        monkeypatch.setattr(probe, "_last", None)
        assert probe.client_status() == {"client": "wrong", "fallback": "local"}
        monkeypatch.setenv("LLM_PROVIDER", "ollama")
        assert probe.client_status() is None
    finally:
        stop()


def test_a_client_on_another_machine_is_checked_through_the_proxy(monkeypatch: pytest.MonkeyPatch) -> None:
    """The proxy here is a plain HTTP proxy: it gets the absolute URL, so the client's host is never looked up."""
    proxy_url, stop = _serve(200, b'{"data": []}', "application/json")
    try:
        monkeypatch.setenv("LLM_PROXY_URL", proxy_url.removesuffix("/v1"))
        assert probe.check_client("http://zkapi.invalid/v1").status == "ok"  # .invalid never resolves: only the proxy could answer
    finally:
        stop()


def test_a_client_on_this_machine_never_uses_the_proxy(monkeypatch: pytest.MonkeyPatch) -> None:
    base_url, stop = _serve(200, b'{"data": []}', "application/json")
    try:
        monkeypatch.setenv("LLM_PROXY_URL", "http://127.0.0.1:9")  # nothing listens: using it would fail
        assert probe.check_client(base_url).status == "ok"
    finally:
        stop()


def test_a_proxy_that_is_down_is_said_as_such_and_never_a_direct_check(monkeypatch: pytest.MonkeyPatch) -> None:
    """#260: the page then shows its private-connection note, not "start zkapi-clientd"."""
    from agent_core.providers import egress

    base_url, stop = _serve(200, b"{}", "application/json")
    stop()  # nothing listens where the proxy should be
    monkeypatch.setenv("LLM_PROXY_URL", base_url.removesuffix("/v1"))
    assert probe.check_client("http://zkapi.invalid/v1").status == "private_connection"
    assert not egress.went_direct()


def test_through_a_working_proxy_a_client_that_does_not_answer_is_unreachable(monkeypatch: pytest.MonkeyPatch) -> None:
    """The proxy answers 502 to the client's address: the proxy works, the client does not answer."""
    proxy_url, stop = _serve(502, b"", "text/plain")
    try:
        monkeypatch.setenv("LLM_PROXY_URL", proxy_url.removesuffix("/v1"))
        monkeypatch.setattr(probe.httpx.Client, "get", _raise_proxy_error)
        assert probe.check_client("http://zkapi.invalid/v1").status == "unreachable"
    finally:
        stop()


def _raise_proxy_error(self, *args, **kwargs):
    raise probe.httpx.ProxyError("the proxy could not reach it")


def test_a_client_that_answers_slowly_keeps_its_last_answer_and_one_that_stops_does_not(monkeypatch: pytest.MonkeyPatch) -> None:
    # zkapi-clientd fetches zkAPI's catalog over the internet for every /models answer: it often takes over the
    # check's time while the client runs, which must not show as "not answering" (the note under the chat box flickered).
    monkeypatch.setattr(probe, "_TIMEOUT_S", 0.3)
    delay = {"s": 0.0}
    body = b'{"data": [{"id": "anthropic/claude-haiku-5.5"}]}'

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            threading.Event().wait(delay["s"])
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args: object) -> None:
            pass

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)  # a slow answer does not hold up the next check
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base_url = f"http://127.0.0.1:{httpd.server_port}/v1"
    try:
        delay["s"] = 1.0
        assert probe.check_client(base_url).status == "unreachable"  # slow with no answer yet: nothing to go on
        delay["s"] = 0.0
        answered = probe.check_client(base_url)
        assert answered.status == "ok"
        delay["s"] = 1.0
        assert probe.check_client(base_url) == answered  # slow again: still the client that answered
    finally:
        httpd.shutdown()
        httpd.server_close()
    # Stopped: nothing takes the connection, so it is not answering, whatever it said before.
    assert probe.check_client(base_url).status == "unreachable"
