"""Hosted-model traffic really takes the route in LLM_PROXY_URL; models on this machine never do.

Two small fake proxies run on 127.0.0.1 and record what reaches them. Nothing here uses the internet:
the "hosted" servers have names under .invalid, which can never resolve, so a request that skipped
the proxy fails instead of reaching anything.
"""

import asyncio
import json
import socket
import socketserver
import struct
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import anthropic
import httpx
import pytest

from agent_core.messages import Message, TextPart
from agent_core.providers import egress as egress_module
from agent_core.providers.anthropic_llm import AnthropicProvider
from agent_core.providers.base import ModelPrivateConnectionError, ProviderError
from agent_core.providers.claude_cli import ClaudeCliProvider
from agent_core.providers.egress import (
    DIRECT,
    PROXY_ENV,
    USER_AGENT,
    allow_direct,
    parse_proxy_url,
    went_direct,
)
from agent_core.providers.http_model import HttpModelProvider

REPLY = {
    "choices": [{"message": {"role": "assistant", "content": "hi"}, "finish_reason": "stop"}],
    "usage": {"prompt_tokens": 1, "completion_tokens": 1},
}
HELLO = [Message(role="user", parts=[TextPart(text="hello")])]


class _Recorder(BaseHTTPRequestHandler):
    """An HTTP proxy that answers every request itself and records its request line."""

    seen: list[str]

    def _answer(self) -> None:
        self.seen.append(f"{self.command} {self.path}")
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        if self.command == "CONNECT":  # HTTPS through the proxy: refuse, the line is all we need
            self.send_response(502)
            self.end_headers()
            return
        body = json.dumps(REPLY).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_POST = do_GET = do_CONNECT = _answer

    def log_message(self, *args) -> None:  # keep test output quiet
        pass


def _serve(handler_seen: list[str]) -> tuple[ThreadingHTTPServer, int]:
    handler = type("Handler", (_Recorder,), {"seen": handler_seen})
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, server.server_address[1]


@pytest.fixture
def http_proxy():
    seen: list[str] = []
    server, port = _serve(seen)
    yield f"http://127.0.0.1:{port}", seen
    server.shutdown()


@pytest.fixture
def local_server():
    """A model server on this machine (like llama-server on 127.0.0.1)."""
    seen: list[str] = []
    server, port = _serve(seen)
    yield f"http://127.0.0.1:{port}", seen
    server.shutdown()


async def _generate(provider: HttpModelProvider) -> None:
    try:
        await provider.generate(HELLO, [])
    finally:
        await provider.aclose()


async def test_a_hosted_model_goes_through_the_proxy(http_proxy):
    proxy_url, seen = http_proxy
    provider = HttpModelProvider(
        "http://hosted.invalid", "m", "openai", num_ctx=1, egress=parse_proxy_url(proxy_url)
    )
    await _generate(provider)
    assert seen == ["POST http://hosted.invalid/v1/chat/completions"]


async def test_a_model_on_this_machine_never_goes_through_the_proxy(http_proxy, local_server):
    proxy_url, proxy_seen = http_proxy
    local_url, local_seen = local_server
    provider = HttpModelProvider(
        local_url, "m", "openai", num_ctx=1, egress=parse_proxy_url(proxy_url)
    )
    await _generate(provider)
    assert proxy_seen == []
    assert local_seen == ["POST /v1/chat/completions"]


async def test_no_setting_means_direct_even_with_proxy_variables_in_the_shell(
    http_proxy, local_server, monkeypatch
):
    proxy_url, proxy_seen = http_proxy
    for name in (
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ):
        monkeypatch.setenv(name, proxy_url)
    monkeypatch.delenv("NO_PROXY", raising=False)
    monkeypatch.delenv("no_proxy", raising=False)
    # A hosted name: with the shell's proxy it would reach the recorder; direct, it cannot resolve.
    with pytest.raises(ProviderError):
        await _generate(
            HttpModelProvider("http://hosted.invalid", "m", "openai", num_ctx=1, egress=DIRECT)
        )
    # A local server is reached directly, as before.
    local_url, local_seen = local_server
    await _generate(HttpModelProvider(local_url, "m", "openai", num_ctx=1, egress=DIRECT))
    assert local_seen == ["POST /v1/chat/completions"]
    assert proxy_seen == []


async def test_the_setting_is_read_from_the_environment_when_not_given(http_proxy, monkeypatch):
    proxy_url, seen = http_proxy
    monkeypatch.setenv(PROXY_ENV, proxy_url)
    await _generate(HttpModelProvider("http://hosted.invalid", "m", "openai", num_ctx=1))
    assert seen == ["POST http://hosted.invalid/v1/chat/completions"]


class _Socks5(socketserver.BaseRequestHandler):
    """A SOCKS5 proxy that records the address type and destination it is asked for, then answers
    the HTTP request itself."""

    seen: list[tuple[int, str]]

    def handle(self) -> None:
        conn: socket.socket = self.request
        _version, methods = conn.recv(2)
        conn.recv(methods)
        conn.sendall(bytes([5, 0]))  # no authentication
        _, _command, _, address_type = conn.recv(4)
        if address_type == 3:  # a name: the proxy looks it up (socks5h)
            destination = conn.recv(conn.recv(1)[0]).decode()
        elif address_type == 1:  # an IPv4 address this machine looked up itself
            destination = socket.inet_ntoa(conn.recv(4))
        else:
            destination = conn.recv(16).hex()
        port = struct.unpack(">H", conn.recv(2))[0]
        self.seen.append((address_type, f"{destination}:{port}"))
        conn.sendall(bytes([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
        # HTTPS: the client now starts TLS, which this fake cannot answer. It stops waiting after a
        # moment and closes the connection, so the client fails at once instead of hanging.
        conn.settimeout(1)
        request = b""
        while b"\r\n\r\n" not in request:
            try:
                chunk = conn.recv(4096)
            except TimeoutError:
                return
            if not chunk:
                return
            request += chunk
        head, _, rest = request.partition(b"\r\n\r\n")
        length = next(
            (
                int(line.split(b":")[1])
                for line in head.split(b"\r\n")
                if line.lower().startswith(b"content-length")
            ),
            0,
        )
        while len(rest) < length:
            rest += conn.recv(4096)
        body = json.dumps(REPLY).encode()
        conn.sendall(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n"
            + f"Content-Length: {len(body)}\r\n\r\n".encode()
            + body
        )


@pytest.fixture
def socks_proxy():
    seen: list[tuple[int, str]] = []
    server = socketserver.ThreadingTCPServer(
        ("127.0.0.1", 0), type("H", (_Socks5,), {"seen": seen})
    )
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"socks5h://127.0.0.1:{server.server_address[1]}", seen
    server.shutdown()
    server.server_close()


async def test_socks5h_hands_the_proxy_the_name_so_this_machine_never_looks_it_up(socks_proxy):
    proxy_url, seen = socks_proxy
    egress = parse_proxy_url(proxy_url)
    await _generate(
        HttpModelProvider("http://hosted.invalid", "m", "openai", num_ctx=1, egress=egress)
    )
    assert seen == [(3, "hosted.invalid:80")]  # address type 3: a name, not an address


async def test_our_proxy_wins_over_proxy_variables_in_the_shell(
    http_proxy, socks_proxy, monkeypatch
):
    shell_proxy, shell_seen = http_proxy
    ours, our_seen = socks_proxy
    for name in (
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ):
        monkeypatch.setenv(name, shell_proxy)
    egress = parse_proxy_url(ours)
    await _generate(
        HttpModelProvider("http://hosted.invalid", "m", "openai", num_ctx=1, egress=egress)
    )
    provider = AnthropicProvider("claude-haiku-5-5", "test-key", egress=egress)
    try:
        with pytest.raises(anthropic.APIConnectionError):
            await _ask_anthropic(provider)
    finally:
        await provider.aclose()
    assert shell_seen == []
    assert our_seen == [(3, "hosted.invalid:80"), (3, "api.anthropic.com:443")]


async def _ask_anthropic(provider: AnthropicProvider) -> None:
    await provider._client.with_options(max_retries=0).messages.create(
        model="claude-haiku-5-5", max_tokens=1, messages=[{"role": "user", "content": "hello"}]
    )


async def test_anthropic_goes_through_the_proxy(http_proxy):
    proxy_url, seen = http_proxy
    provider = AnthropicProvider("claude-haiku-5-5", "test-key", egress=parse_proxy_url(proxy_url))
    try:
        with pytest.raises(anthropic.APIConnectionError):
            await provider._client.with_options(max_retries=0).messages.create(
                model="claude-haiku-5-5",
                max_tokens=1,
                messages=[{"role": "user", "content": "hello"}],
            )
    finally:
        await provider.aclose()
    assert seen == ["CONNECT api.anthropic.com:443"]


async def test_anthropic_ignores_proxy_variables_in_the_shell(http_proxy, monkeypatch):
    proxy_url, seen = http_proxy
    for name in ("HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"):
        monkeypatch.setenv(name, proxy_url)
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "https://hosted.invalid")
    provider = AnthropicProvider("claude-haiku-5-5", "test-key", egress=DIRECT)
    try:
        with pytest.raises(anthropic.APIConnectionError):
            await provider._client.with_options(max_retries=0).messages.create(
                model="claude-haiku-5-5",
                max_tokens=1,
                messages=[{"role": "user", "content": "hello"}],
            )
    finally:
        await provider.aclose()
    assert seen == []


def test_claude_cli_refuses_to_run_when_a_proxy_is_set(monkeypatch):
    monkeypatch.setenv(PROXY_ENV, "socks5h://127.0.0.1:9050")
    with pytest.raises(ValueError, match="cannot be sent through LLM_PROXY_URL") as info:
        ClaudeCliProvider("haiku")
    assert "restart the chat server" in str(info.value)


# --- fail closed: a broken route stops the request; nothing is retried without the proxy ----------


def _closed_port() -> int:
    """A port on 127.0.0.1 where nothing listens: a proxy that is not running."""
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture
def lookups(monkeypatch):
    """Every name this machine looks up. A request that skipped the proxy would look up the model."""
    seen: list[str] = []
    real = socket.getaddrinfo

    def recording(host, *args, **kwargs):
        seen.append(host.decode() if isinstance(host, bytes) else str(host))
        return real(host, *args, **kwargs)

    monkeypatch.setattr(socket, "getaddrinfo", recording)
    return seen


@pytest.mark.parametrize("scheme", ["http", "socks5h"])
async def test_a_proxy_that_is_not_running_means_nothing_is_sent(scheme, lookups):
    """#260: never a silent switch to the user's own address."""
    egress = parse_proxy_url(f"{scheme}://user:hunter2@127.0.0.1:{_closed_port()}")
    provider = HttpModelProvider("https://hosted.invalid", "m", "openai", num_ctx=1, egress=egress)
    with pytest.raises(ModelPrivateConnectionError) as info:
        await _generate(provider)
    assert info.value.reason == "down"
    assert "hunter2" not in str(info.value)
    assert "hosted.invalid" not in lookups  # no direct try
    assert not went_direct()


async def test_a_proxy_that_refuses_the_connection_means_nothing_is_sent(http_proxy, lookups):
    proxy_url, seen = http_proxy  # this fake answers CONNECT (HTTPS) with 502
    provider = HttpModelProvider(
        "https://hosted.invalid", "m", "openai", num_ctx=1, egress=parse_proxy_url(proxy_url)
    )
    with pytest.raises(ModelPrivateConnectionError) as info:
        await _generate(provider)
    assert info.value.reason == "unreachable"  # the proxy answers; it could not reach the model
    assert seen == ["CONNECT hosted.invalid:443"]
    assert "hosted.invalid" not in lookups


@pytest.mark.parametrize("scheme", ["http", "socks5h"])
async def test_the_users_ok_lets_one_request_go_directly(scheme, lookups):
    egress = parse_proxy_url(f"{scheme}://127.0.0.1:{_closed_port()}")
    provider = HttpModelProvider("https://hosted.invalid", "m", "openai", num_ctx=1, egress=egress)
    with allow_direct(True), pytest.raises(ProviderError) as info:  # .invalid never resolves: the direct try fails
        await _generate(provider)
    assert not isinstance(info.value, ModelPrivateConnectionError)
    assert "hosted.invalid" in lookups  # the direct try
    assert went_direct()
    lookups.clear()
    again = HttpModelProvider("https://hosted.invalid", "m", "openai", num_ctx=1, egress=egress)
    with pytest.raises(ModelPrivateConnectionError):  # the OK was for that request only
        await _generate(again)
    assert "hosted.invalid" not in lookups


async def test_asking_whether_the_proxy_answers_does_not_stop_other_chats(monkeypatch):
    """The question waits up to PROBE_TIMEOUT_S: it runs off the event loop that serves every chat."""
    def slow_answer(proxy_url):
        time.sleep(0.3)
        return False

    monkeypatch.setattr(egress_module, "proxy_answers", slow_answer)
    provider = HttpModelProvider("https://hosted.invalid", "m", "openai", num_ctx=1,
                                 egress=parse_proxy_url(f"http://127.0.0.1:{_closed_port()}"))
    ticks = 0

    async def other_chat():
        nonlocal ticks
        while True:
            await asyncio.sleep(0.01)
            ticks += 1

    ticker = asyncio.create_task(other_chat())
    try:
        with pytest.raises(ModelPrivateConnectionError):
            await _generate(provider)
    finally:
        ticker.cancel()
    assert ticks >= 10  # it kept running while the proxy was asked


async def test_without_a_proxy_a_failure_is_an_ordinary_model_error():
    provider = HttpModelProvider("https://hosted.invalid", "m", "openai", num_ctx=1, egress=DIRECT)
    with pytest.raises(ProviderError) as info:
        await _generate(provider)
    assert not isinstance(info.value, ModelPrivateConnectionError)
    assert not went_direct()


@pytest.mark.parametrize("allowed", [False, True])
async def test_anthropic_with_its_proxy_down_sends_nothing_unless_the_user_allows_it(lookups, monkeypatch, allowed):
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "https://anthropic.invalid")  # never the real API
    egress = parse_proxy_url(f"http://user:hunter2@127.0.0.1:{_closed_port()}")
    provider = AnthropicProvider("claude-haiku-5-5", "test-key", egress=egress)
    try:
        with allow_direct(allowed), pytest.raises(ProviderError) as info:
            await provider.generate(HELLO, [])
    finally:
        await provider.aclose()
    assert "hunter2" not in str(info.value)
    assert isinstance(info.value, ModelPrivateConnectionError) is not allowed
    assert ("anthropic.invalid" in lookups) is allowed  # the direct try, only with the OK
    assert went_direct() is allowed


# --- headers: nothing that describes this machine leaves with a request ----------------------------


class _HeaderRecorder(BaseHTTPRequestHandler):
    """An HTTP proxy that records every request's headers. It answers 200 with REPLY, or, when
    `fail` is set, 500 with a 1 ms retry delay so the anthropic SDK retries at once."""

    requests: list[dict[str, str]]
    fail: bool

    def do_POST(self) -> None:
        self.requests.append({k.lower(): v for k, v in self.headers.items()})
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        body = json.dumps(REPLY).encode()
        self.send_response(500 if self.fail else 200)
        self.send_header("Content-Type", "application/json")
        self.send_header("retry-after-ms", "1")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args) -> None:
        pass


def _header_proxy(fail: bool):
    requests: list[dict[str, str]] = []
    handler = type("H", (_HeaderRecorder,), {"requests": requests, "fail": fail})
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}", requests


def _assert_says_nothing_about_this_machine(headers: dict[str, str]) -> None:
    assert headers["user-agent"] == USER_AGENT
    assert not [name for name in headers if name.startswith("x-stainless-")]
    for value in headers.values():
        for detail in (
            "python",
            "httpx",
            "macos",
            "darwin",
            "linux",
            "windows",
            "arm64",
            "x86",
            "cpython",
        ):
            assert detail not in value.lower(), (detail, value)


async def test_openrouter_requests_carry_only_a_fixed_user_agent():
    server, proxy_url, requests = _header_proxy(fail=False)
    try:
        await _generate(
            HttpModelProvider(
                "http://hosted.invalid",
                "m",
                "openai",
                num_ctx=1,
                api_key="k",
                egress=parse_proxy_url(proxy_url),
            )
        )
    finally:
        server.shutdown()
    assert len(requests) == 1
    _assert_says_nothing_about_this_machine(requests[0])
    assert requests[0]["authorization"] == "Bearer k"  # what the API needs still goes


async def test_anthropic_requests_and_retries_carry_no_machine_headers(monkeypatch):
    server, proxy_url, requests = _header_proxy(fail=True)
    monkeypatch.setenv(
        "ANTHROPIC_BASE_URL", "http://hosted.invalid"
    )  # plain HTTP: the proxy can read it
    provider = AnthropicProvider("claude-haiku-5-5", "test-key", egress=parse_proxy_url(proxy_url))
    try:
        with pytest.raises(ProviderError):
            await provider.generate(HELLO, [])  # 500 every time: the SDK retries twice
    finally:
        await provider.aclose()
        server.shutdown()
    assert len(requests) == 3  # the first try and both retries
    for headers in requests:
        _assert_says_nothing_about_this_machine(headers)
        assert headers["anthropic-version"]  # what the API needs still goes


async def test_a_direct_route_is_scrubbed_too():
    """Headers are removed whatever the route: with no proxy they still describe the machine."""
    seen: list[dict[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append({k.lower(): v for k, v in request.headers.items()})
        return httpx.Response(200, json=REPLY)

    provider = HttpModelProvider(
        "https://hosted.invalid",
        "m",
        "openai",
        num_ctx=1,
        egress=DIRECT,
        transport=httpx.MockTransport(handler),
    )
    await _generate(provider)
    _assert_says_nothing_about_this_machine(seen[0])


# ---- a service that refuses the Tor exit (Google's robot page for Gemini; found testing over real Tor)

ROBOT_PAGE = httpx.Response(403, headers={"content-type": "text/html; charset=UTF-8"}, text="<html>Error 403 (Forbidden)!!1 robot.png</html>")


def _over_tor(monkeypatch, answers: list[httpx.Response]) -> tuple[HttpModelProvider, list[str]]:
    """A provider on a Tor route whose requests get `answers` in turn; returns the user names they used."""
    monkeypatch.setattr(egress_module, "accepts_user_names", lambda host, port: True)
    provider = HttpModelProvider("https://generativelanguage.googleapis.com/v1beta/openai", "m", "openai", num_ctx=1,
                                 egress=parse_proxy_url("socks5h://127.0.0.1:9050"))  # fmt: skip
    users: list[str] = []
    queue = list(answers)

    def client(proxy: str | None) -> httpx.AsyncClient:
        def handler(request: httpx.Request) -> httpx.Response:
            users.append(httpx.URL(proxy).username if proxy else "direct")
            return queue.pop(0)

        return httpx.AsyncClient(base_url="https://generativelanguage.googleapis.com", transport=httpx.MockTransport(handler))

    provider._new_client = client
    provider._client = client(provider._proxy)
    return provider, users


async def test_a_refused_tor_exit_is_tried_again_on_a_fresh_circuit(monkeypatch):
    provider, users = _over_tor(monkeypatch, [ROBOT_PAGE, httpx.Response(200, json=REPLY)])
    await _generate(provider)
    assert users[0] == "ethps-model"
    assert users[1].startswith("ethps-model-") and users[1] != users[0]  # another circuit, same purpose


async def test_when_every_exit_is_refused_the_page_hears_of_the_private_connection_not_a_model_failure(monkeypatch):
    provider, users = _over_tor(monkeypatch, [ROBOT_PAGE] * (egress_module.CIRCUIT_RETRIES + 1))
    with pytest.raises(ModelPrivateConnectionError) as info:
        await _generate(provider)
    assert info.value.reason == "unreachable"
    assert len(set(users)) == egress_module.CIRCUIT_RETRIES + 1 and "direct" not in users


async def test_every_exit_refused_with_the_users_ok_goes_directly(monkeypatch):
    provider, users = _over_tor(monkeypatch, [ROBOT_PAGE] * (egress_module.CIRCUIT_RETRIES + 1) + [httpx.Response(200, json=REPLY)])
    with allow_direct(True):
        await _generate(provider)
    assert users[-1] == "direct"


async def test_a_rate_limit_from_behind_cloudflare_is_the_services_own_answer(monkeypatch):
    """OpenRouter's errors come from Cloudflare's servers in JSON (seen over real Tor): a 429 there is the
    rate limit, not a Tor block, so it is neither retried on other circuits nor reported as the connection."""
    limited = httpx.Response(429, headers={"server": "cloudflare", "content-type": "application/json"}, json={"error": {"message": "rate limited"}})
    provider, users = _over_tor(monkeypatch, [limited])
    with pytest.raises(ProviderError) as info:
        await _generate(provider)
    assert not isinstance(info.value, ModelPrivateConnectionError)
    assert users == ["ethps-model"]


async def test_an_ordinary_json_error_is_not_a_refused_exit(monkeypatch):
    """A 403 in JSON is the service's own answer (a bad key): passed on, never retried on other circuits."""
    provider, users = _over_tor(monkeypatch, [httpx.Response(403, json={"error": {"message": "bad key"}})])
    with pytest.raises(ProviderError) as info:
        await _generate(provider)
    assert not isinstance(info.value, ModelPrivateConnectionError)
    assert users == ["ethps-model"]
