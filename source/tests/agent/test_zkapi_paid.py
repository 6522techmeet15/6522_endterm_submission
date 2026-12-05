"""Every chat answer through the zkapi provider is paid by the zkAPI client, or the chat says it is not.

The real chat server (server.py) runs as its own process with model.provider = "zkapi". In place of
zkapi-clientd, a fake paid client on 127.0.0.1 keeps a balance, charges every request, gives every
request a fresh key, refuses with 402 when the balance runs out, and records what reaches it. A fake
local model stands in for [model.local].

What this shows: ETHPS sends every hosted model call to the client, sends no key of its own, makes no
other hosted connection, and never shows an unpaid answer as the hosted model's. What it cannot show:
that the real client pays. That needs zkapi-clientd on Sepolia (agent_core/providers/zkapi.md).
"""

import http.client
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import uuid
from collections.abc import Iterator
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

AGENT_DIR = Path(__file__).resolve().parents[2] / "packages" / "agent"
TOKEN = "zkapi-paid-test-token-0123456789"
PAGE = "http://localhost:5173"
MODEL = "anthropic/claude-haiku-4.5"
PRICE = 3  # credit units a request costs at the fake client
# Set in the chat server's environment. It must never reach the client or anything else: with
# provider = "zkapi", the client pays and ETHPS holds no OpenRouter key.
CANARY_KEY = "sk-or-v1-canary-0000000000000000000000000000"


def _reply(text: str) -> dict[str, Any]:
    return {
        "choices": [{"message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 10, "completion_tokens": 3},
    }


@dataclass
class Fake:
    """A fake OpenAI-compatible server. With a balance it is the zkAPI client; without, a local model."""

    answer: str
    balance: int | None = None  # None: never charges (the local model)
    requests: list[dict[str, Any]] = field(default_factory=list)  # {"headers", "body"} per request
    keys: list[str] = field(default_factory=list)  # one fresh key per paid request
    refused: int = 0
    _server: ThreadingHTTPServer | None = None
    _lock: threading.Lock = field(default_factory=threading.Lock)

    def start(self) -> str:
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)))
                with fake._lock:
                    fake.requests.append({"path": self.path, "headers": dict(self.headers), "body": body})
                    if fake.balance is not None and fake.balance < PRICE:
                        fake.refused += 1
                        self._send(402, {"error": {"message": "insufficient balance in the deposit note"}})
                        return
                    if fake.balance is not None:
                        fake.balance -= PRICE
                        fake.keys.append(f"sk-or-lease-{uuid.uuid4().hex}")
                self._send(200, _reply(fake.answer))

            def _send(self, status: int, payload: dict[str, Any]) -> None:
                data = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                if fake.balance is not None:
                    self.send_header("X-Request-Id", f"req-{len(fake.requests)}")  # what the real client's log would name
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args: object) -> None:
                pass

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self._server.serve_forever, daemon=True).start()
        return f"http://127.0.0.1:{self._server.server_address[1]}"

    @property
    def port(self) -> int:
        assert self._server is not None
        return self._server.server_address[1]

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()


class _Recorder(BaseHTTPRequestHandler):
    """LLM_PROXY_URL: any hosted connection the chat server makes on its own lands here."""

    seen: list[str]

    def _record(self) -> None:
        self.seen.append(f"{self.command} {self.path}")
        self.send_response(502)
        self.end_headers()

    do_GET = do_POST = do_CONNECT = _record

    def log_message(self, *args: object) -> None:
        pass


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@dataclass
class ChatServer:
    port: int
    process: subprocess.Popen[str]
    proxy_seen: list[str]
    data_dir: Path

    @property
    def debug_log(self) -> Path:
        """Where debug mode also writes the server's log lines."""
        return self.data_dir / ".ethps-local" / "chat-server.log"

    def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> tuple[int, dict[str, Any]]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        headers = {"X-Chat-Token": TOKEN, "Origin": PAGE, "Content-Type": "application/json"}
        conn.request(method, path, body=json.dumps(body) if body is not None else None, headers=headers)
        response = conn.getresponse()
        data = json.loads(response.read() or b"{}")
        conn.close()
        return response.status, data

    def output(self) -> str:
        """Everything the server logged, after stopping it."""
        self.process.terminate()
        return self.process.communicate(timeout=10)[0]

    def chat(self, text: str) -> tuple[int, dict[str, Any]]:
        return self.request("POST", "/chat?network=sepolia", {"messages": [{"role": "user", "parts": [{"type": "text", "text": text}]}]})


@pytest.fixture
def start_chat_server(tmp_path: Path) -> Iterator[Any]:
    started: list[tuple[subprocess.Popen[str], ThreadingHTTPServer]] = []

    def start(*, client_url: str, local_url: str, fallback: str, debug: bool = False) -> ChatServer:
        seen: list[str] = []
        proxy = ThreadingHTTPServer(("127.0.0.1", 0), type("Proxy", (_Recorder,), {"seen": seen}))
        threading.Thread(target=proxy.serve_forever, daemon=True).start()
        port = _free_port()
        env = {
            k: v for k, v in os.environ.items()
            if not k.startswith(("LLM_", "ZKAPI_", "LOCAL_MODEL_", "ETHPS_", "OPENROUTER_", "ANTHROPIC_"))
        }  # fmt: skip
        env |= {
            "ETHPS_IGNORE_LOCAL_SETTINGS": "1",
            "ETHPS_CHAT_PORT": str(port),
            "CHAT_TOKEN": TOKEN,
            "LLM_PROVIDER": "zkapi",
            "LLM_MODEL": MODEL,
            "ZKAPI_BASE_URL": f"{client_url}/v1",
            "ZKAPI_FALLBACK": fallback,
            "LOCAL_MODEL_BASE_URL": local_url,
            "LOCAL_MODEL_NAME": "fake-local",
            "LOCAL_MODEL_API": "openai",
            "OPENROUTER_API_KEY": CANARY_KEY,
            "ETHPS_DEBUG": "1" if debug else "0",
            "ETHPS_DATA_DIR": str(tmp_path / "data"),  # where debug mode's log file goes: never the repository
            "LLM_PROXY_URL": f"http://127.0.0.1:{proxy.server_address[1]}",
        }
        process = subprocess.Popen(
            [sys.executable, "server.py"], cwd=AGENT_DIR, env=env,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )  # fmt: skip
        started.append((process, proxy))
        server = ChatServer(port, process, seen, tmp_path / "data")
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if process.poll() is not None:
                pytest.fail(f"the chat server stopped:\n{process.stdout.read() if process.stdout else ''}")
            try:
                if server.request("GET", "/health")[0] == 200:
                    return server
            except OSError:
                time.sleep(0.1)
        pytest.fail("the chat server did not answer /health within 60 s")

    yield start
    for process, proxy in started:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
        proxy.shutdown()
        proxy.server_close()


@pytest.fixture
def fakes() -> Iterator[tuple[Fake, Fake]]:
    client, local = Fake("paid answer", balance=100), Fake("local answer")
    yield client, local
    client.stop()
    local.stop()


def _content(payload: dict[str, Any]) -> str:
    return payload["decision"]["content"]


def test_every_answer_is_paid_by_the_client_and_nothing_else_pays(start_chat_server, fakes) -> None:
    client, local = fakes
    server = start_chat_server(client_url=client.start(), local_url=local.start(), fallback="none")

    status, health = server.request("GET", "/health")
    assert (status, health["model_route"]) == (200, "zkapi")

    for text in ("what is gas?", "what is a nonce?", "what is an allowance?"):
        status, payload = server.chat(text)
        assert (status, _content(payload), "fallback" in payload) == (200, "paid answer", False)

    calls = client.requests
    assert len(calls) >= 3 and local.requests == []
    # Every model call was charged, each with a fresh key: no answer came without a payment.
    assert client.balance == 100 - PRICE * len(calls)
    assert len(set(client.keys)) == len(calls)
    for call in calls:
        assert call["path"] == "/v1/chat/completions"
        assert call["headers"].get("Authorization") == "Bearer zkapi"  # a placeholder, never a real key
        assert CANARY_KEY not in json.dumps(call)
        assert call["body"]["model"] == MODEL
    # No hosted connection of the server's own: the proxy every hosted call would take saw nothing.
    assert server.proxy_seen == []


def test_tool_definitions_reach_the_client_intact(start_chat_server, fakes) -> None:
    client, local = fakes
    server = start_chat_server(client_url=client.start(), local_url=local.start(), fallback="none")
    status, payload = server.chat("what is gas?")
    assert status == 200, payload
    answer = client.requests[-1]["body"]  # after the routing call, which offers no tools (agent_core/skills.py)
    tools = answer.get("tools") or []
    assert tools, "the chat agent's tools did not reach the client"
    assert all(t["type"] == "function" and t["function"]["name"] for t in tools)
    assert answer["tool_choice"] == "auto"


def test_out_of_funds_without_fallback_is_an_error_not_an_answer(start_chat_server, fakes) -> None:
    client, local = fakes
    client.balance = PRICE - 1
    server = start_chat_server(client_url=client.start(), local_url=local.start(), fallback="none")
    status, payload = server.chat("what is gas?")
    assert status == 502 and "decision" not in payload
    assert (client.refused, client.keys, local.requests) == (1, [], [])


def test_out_of_funds_with_fallback_answers_locally_and_says_so(start_chat_server, fakes) -> None:
    client, local = fakes
    client.balance = 0
    server = start_chat_server(client_url=client.start(), local_url=local.start(), fallback="local")
    status, payload = server.chat("what is gas?")
    assert (status, _content(payload), payload.get("fallback")) == (200, "local answer", "local")
    assert client.refused >= 1 and client.keys == [] and len(local.requests) >= 1
    # The stand-in is on this machine and gets no key either.
    assert all(CANARY_KEY not in json.dumps(call) for call in local.requests)


@pytest.mark.parametrize(("fallback", "status"), [("none", 502), ("local", 200)])
def test_a_stopped_client_is_an_error_or_a_marked_local_answer(start_chat_server, fakes, fallback, status) -> None:
    _, local = fakes
    nothing_listens = f"http://127.0.0.1:{_free_port()}"
    server = start_chat_server(client_url=nothing_listens, local_url=local.start(), fallback=fallback)
    got, payload = server.chat("what is gas?")
    assert got == status
    if fallback == "local":
        assert (_content(payload), payload.get("fallback")) == ("local answer", "local")
    else:
        assert "decision" not in payload and local.requests == []


def _model_call_lines(output: str) -> list[str]:
    return [line for line in output.splitlines() if "model call:" in line]


def test_debug_mode_logs_each_paid_call_with_the_clients_reference_and_no_content(start_chat_server, fakes) -> None:
    client, local = fakes
    server = start_chat_server(client_url=client.start(), local_url=local.start(), fallback="none", debug=True)
    assert server.chat("what is gas? secret-word-xyzzy")[0] == 200
    output = server.output()
    lines = _model_call_lines(output)
    assert len(lines) == len(client.requests) >= 1
    assert all("the zkAPI client" in line and "status 200" in line and "ref x-request-id=req-" in line and "ms" in line for line in lines)
    assert all(f"127.0.0.1:{client.port}" in line for line in lines)
    for secret in ("secret-word-xyzzy", "paid answer", CANARY_KEY, "sk-or-lease"):
        assert secret not in output


def test_debug_mode_keeps_a_log_file_that_ties_model_calls_to_their_request(start_chat_server, fakes) -> None:
    client, local = fakes
    server = start_chat_server(client_url=client.start(), local_url=local.start(), fallback="none", debug=True)
    assert server.chat("what is gas? secret-word-xyzzy")[0] == 200
    assert server.chat("what is a nonce?")[0] == 200
    output = server.output()  # stops the server
    text = server.debug_log.read_text(encoding="utf-8")
    assert str(server.debug_log) in output  # the terminal says where the file is
    lines = text.splitlines()
    # UTC times with a date, like the client's own log: 2026-11-24 08:21:38.123Z
    assert all(re.match(r"\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}Z ", line) for line in lines)
    # Each chat request has its model call line(s) and its request line under the same number.
    for number in (1, 2):
        assert any(f"#{number} model call:" in line and "status 200" in line for line in lines)
        assert any(f"#{number} /chat -> " in line and "200 final_response" in line for line in lines)
    assert len([line for line in lines if "model call:" in line]) == len(client.requests)
    for secret in ("secret-word-xyzzy", "paid answer", CANARY_KEY, "sk-or-lease", TOKEN):
        assert secret not in text


def test_no_log_file_without_debug_mode(start_chat_server, fakes) -> None:
    client, local = fakes
    server = start_chat_server(client_url=client.start(), local_url=local.start(), fallback="none")
    assert server.chat("what is gas?")[0] == 200
    server.output()
    assert not server.debug_log.exists()


def test_debug_mode_logs_the_local_fallback(start_chat_server, fakes) -> None:
    _, local = fakes
    server = start_chat_server(client_url=f"http://127.0.0.1:{_free_port()}", local_url=local.start(), fallback="local", debug=True)
    assert server.chat("what is gas?")[0] == 200
    lines = _model_call_lines(server.output())
    assert any("failed (ConnectError)" in line for line in lines)
    assert any("fallback=local" in line for line in lines)


def test_the_model_call_log_is_off_without_debug_mode(start_chat_server, fakes) -> None:
    client, local = fakes
    server = start_chat_server(client_url=client.start(), local_url=local.start(), fallback="none")
    assert server.chat("what is gas?")[0] == 200
    assert _model_call_lines(server.output()) == []
