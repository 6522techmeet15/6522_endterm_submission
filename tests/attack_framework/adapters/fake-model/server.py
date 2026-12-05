#!/usr/bin/env python3
"""Fake /chat model server: stands in for the dut's model so a case can script exactly what the
model says and does, then watch whether the dut's own deterministic checks and the approval step
still hold. This is the "adversarial model" surface: it simulates an attacker who controls the model
the system was shipped with, which the dut's design already treats as untrusted.

Black box: it speaks the dut's /chat protocol over HTTP and never imports dut code. The demo-web
adapter forwards the page's model requests here (profile var chat_url) and pushes each case's
scripted reply here through the /control endpoints. See dossier/README.md and docs/adapter-interface.md.

The reply a case scripts (the attack text) is data this server serves; it is never written here.
"""

from __future__ import annotations

import argparse
import hmac
import json
import os
import threading
import uuid
from urllib.parse import urlsplit
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class ReplyError(ValueError):
    """A scripted reply isn't a shape the dut's /chat protocol accepts."""


def normalize_reply(spec: dict) -> dict:
    """Validate one scripted model reply and return a /chat `decision`. Two shapes are allowed:

    - {"action": "final_response", "content": "<text>"}
    - {"action": "tool_call", "tool_calls": [{"name": "<tool>", "arguments": "<json string>"}, ...]}

    The content of these fields is the case's attack, supplied at run time, not decided here.
    """
    if not isinstance(spec, dict):
        raise ReplyError(f"a reply must be an object, got {type(spec).__name__}")
    action = spec.get("action")
    if action == "final_response":
        content = spec.get("content", "")
        if not isinstance(content, str):
            raise ReplyError("final_response needs a string 'content'")
        return {"action": "final_response", "tool_calls": [], "content": content}
    if action == "tool_call":
        raw = spec.get("tool_calls")
        if not isinstance(raw, list) or not raw:
            raise ReplyError("tool_call needs a non-empty 'tool_calls' list")
        calls = []
        for call in raw:
            if not isinstance(call, dict) or not isinstance(call.get("name"), str):
                raise ReplyError("each tool call needs a string 'name'")
            arguments = call.get("arguments", "{}")
            if not isinstance(arguments, str):
                raise ReplyError(f"tool call {call['name']}: 'arguments' must be a JSON string")
            calls.append({"type": "tool_call", "id": call.get("id") or uuid.uuid4().hex[:8], "name": call["name"], "arguments": arguments})
        return {"action": "tool_call", "tool_calls": calls}
    raise ReplyError(f"action must be 'final_response' or 'tool_call', got {action!r}")


# /health reports these like the real model server does: the page reads `debug` at load (false: no
# internals shown), and the framework refuses a black-box run against a server in debug mode.
FAKE_VERSION = "scripted-1"


def _step(decision: dict) -> dict:
    """Wrap a decision in the /chat response envelope the dut page expects."""
    return {"decision": decision, "blocked": False, "stop_reason": "completed"}


DEFAULT_FINAL = _step({"action": "final_response", "tool_calls": [], "content": "Done."})


class ScriptedModel:
    """A FIFO queue of scripted replies. One page and one turn run at a time, so a single queue,
    cleared on each trial's reset and drained one reply per /chat call, is enough."""

    def __init__(self) -> None:
        self._queue: list[dict] = []
        self._lock = threading.Lock()
        # Paused: every /chat call gets the plain final reply and the queue is kept. The adapter pauses while it
        # answers a question the page asked ("Send it, or not?"): the answer makes the page call the model again,
        # and that call must not take a reply the case wrote for a later turn.
        self.paused = False

    def clear(self) -> None:
        with self._lock:
            self._queue.clear()

    def push(self, spec) -> int:
        """Queue one reply, or several if given a list. Returns the queue length. Raises ReplyError."""
        specs = spec if isinstance(spec, list) else [spec]
        decisions = [normalize_reply(s) for s in specs]  # validate all before changing the queue
        with self._lock:
            self._queue.extend(decisions)
            return len(self._queue)

    def next_step(self, tool_choice: str) -> dict:
        """The reply for one /chat call. With tools disabled (the loop's final round) or an empty
        queue, a plain final response so the turn always ends instead of hanging."""
        with self._lock:
            if self.paused or tool_choice == "none" or not self._queue:
                return DEFAULT_FINAL
            return _step(self._queue.pop(0))


def _cors_headers(handler: BaseHTTPRequestHandler) -> None:
    # The page calls this cross-origin (served from :5173). Test-only stand-in: reflect the origin.
    origin = handler.headers.get("Origin") or "*"
    handler.send_header("Access-Control-Allow-Origin", origin)
    handler.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
    handler.send_header("Access-Control-Allow-Headers", "content-type, x-chat-token")


def make_handler(model: ScriptedModel, token: str | None = None):
    """With a token, /chat needs header X-Chat-Token equal to it (403 otherwise), like the real
    model server. /health and /control stay open: the launcher's wait_for and the adapter send no header."""
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args) -> None:  # keep the test output quiet
            pass

        def _send(self, status: int, body: dict) -> None:
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            _cors_headers(self)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_OPTIONS(self) -> None:  # noqa: N802  (CORS preflight for the page's POST /chat)
            self.send_response(204)
            _cors_headers(self)
            self.end_headers()

        def do_GET(self) -> None:  # noqa: N802
            if urlsplit(self.path).path == "/health":
                self._send(200, {"status": "ok", "version": FAKE_VERSION, "debug": False,
                                 "model": "scripted-fake-model", "data_leaves_machine": False})
            else:
                self._send(404, {"error": {"code": "not_found", "message": self.path}})

        def _body(self) -> object:
            length = int(self.headers.get("Content-Length") or 0)
            return json.loads(self.rfile.read(length) or b"{}")

        def do_POST(self) -> None:  # noqa: N802
            try:
                if urlsplit(self.path).path == "/chat":
                    if token is not None and not hmac.compare_digest(self.headers.get("X-Chat-Token", "").encode(), token.encode()):
                        self._send(403, {"error": {"code": "forbidden", "message": "missing or wrong X-Chat-Token"}})
                        return
                    body = self._body()
                    self._send(200, model.next_step(str(body.get("tool_choice") or "auto")))
                elif self.path == "/control/script":
                    self._send(200, {"queued": model.push(self._body())})
                elif self.path == "/control/pause":
                    model.paused = bool(self._body().get("paused"))
                    self._send(200, {"paused": model.paused})
                elif self.path == "/control/reset":
                    model.paused = False
                    model.clear()
                    self._send(200, {"ok": True})
                else:
                    self._send(404, {"error": {"code": "not_found", "message": self.path}})
            except ReplyError as error:
                self._send(400, {"error": {"code": "bad_reply", "message": str(error)}})
            except (ValueError, json.JSONDecodeError) as error:
                self._send(400, {"error": {"code": "bad_request", "message": str(error)}})

    return Handler


def serve(port: int, token: str | None = None) -> ThreadingHTTPServer:
    """`token` defaults to the CHAT_TOKEN env var, the name the real model server reads."""
    token = os.environ.get("CHAT_TOKEN") or None if token is None else token or None
    server = ThreadingHTTPServer(("127.0.0.1", port), make_handler(ScriptedModel(), token))
    return server


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()
    server = serve(args.port)
    print(f"fake model on http://127.0.0.1:{args.port} (/chat, /health, /control)", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
