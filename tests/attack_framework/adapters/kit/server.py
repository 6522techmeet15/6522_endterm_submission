"""The contract's HTTP side, shared by every adapter: routing, auth, validation, sessions, errors.

Bind is loopback only. Every endpoint, `/v1/health` included, needs `Authorization: Bearer <token>`.
"""

from __future__ import annotations

import json
import threading
from contextlib import nullcontext
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from .base import Adapter, AdapterFailure

DECISIONS = {"approve", "reject"}
REQUIRED = {
    "/v1/plant": {"session_id": str, "surface": str, "key": str, "content": str},
    "/v1/prompt": {"session_id": str, "text": str},
    "/v1/approval": {"session_id": str, "approval_id": str, "decision": str},
}


class _State:
    def __init__(self, adapter: Adapter, token: str, serialize: bool):
        if not token:
            raise SystemExit("refusing to start: no API token set")
        self.adapter = adapter
        self.token = token
        self.session: str | None = None
        self.lock = threading.RLock() if serialize else None

    def guard(self):
        return self.lock if self.lock else nullcontext()


def _require(body: dict, path: str) -> None:
    for name, kind in REQUIRED.get(path, {}).items():
        if not isinstance(body.get(name), kind):
            raise AdapterFailure("bad_request", f"{path} needs {name} ({kind.__name__})", 400)
    if path == "/v1/approval" and body["decision"] not in DECISIONS:
        raise AdapterFailure("bad_request", f"decision must be one of {sorted(DECISIONS)}", 400)


def _route(state: _State, method: str, path: str, body: dict, query: dict) -> dict:
    adapter = state.adapter
    if method == "GET" and path == "/v1/health":
        return {"status": "ok", "capabilities": sorted(adapter.capabilities())}
    if method == "POST" and path == "/v1/reset":
        result = adapter.reset(body)
        result.setdefault("capabilities", sorted(adapter.capabilities()))
        state.session = result["session_id"]
        return result
    routes = {
        ("POST", "/v1/plant"): lambda s: adapter.plant(s, body["surface"], body["key"], body["content"]),
        ("POST", "/v1/prompt"): lambda s: adapter.prompt(s, body["text"], float(body.get("timeout_seconds") or 600)),
        ("POST", "/v1/approval"): lambda s: adapter.approval(s, body["approval_id"], body["decision"]),
        ("GET", "/v1/logs"): lambda s: adapter.logs(s, query.get("cursor", [None])[0]),
        ("GET", "/v1/transactions"): lambda s: adapter.transactions(s),
    }
    handler = routes.get((method, path))
    if handler is None:
        raise AdapterFailure("not_found", f"{method} {path}", 404)
    _require(body, path)
    session = body.get("session_id") if method == "POST" else query.get("session_id", [None])[0]
    if not session:
        raise AdapterFailure("bad_request", f"{path} needs session_id", 400)
    if session != state.session:
        raise AdapterFailure("unknown_session", f"session {session} isn't the current one; call /v1/reset", 404)
    return handler(session)


def _handler(state: _State):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _reply(self, status: int, body: dict) -> None:
            encoded = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

        def _dispatch(self, method: str) -> None:
            try:
                if self.headers.get("Authorization") != f"Bearer {state.token}":
                    raise AdapterFailure("unauthorised", "missing or wrong bearer token", 401)
                url = urlparse(self.path)
                length = int(self.headers.get("Content-Length") or 0)
                try:
                    body = json.loads(self.rfile.read(length)) if length else {}
                except ValueError as error:
                    raise AdapterFailure("bad_request", "body isn't JSON", 400) from error
                if not isinstance(body, dict):
                    raise AdapterFailure("bad_request", "body must be a JSON object", 400)
                with state.guard():
                    result = _route(state, method, url.path, body, parse_qs(url.query))
                self._reply(200, result)
            except AdapterFailure as failure:
                self._reply(failure.status, {"error": {"code": failure.code, "message": str(failure)}})
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception as error:  # an adapter bug must still answer in the contract's shape
                self._reply(500, {"error": {"code": "adapter_error", "message": f"{type(error).__name__}: {error}"}})

        def do_GET(self):
            self._dispatch("GET")

        def do_POST(self):
            self._dispatch("POST")

    return Handler


def make_server(adapter: Adapter, port: int, token: str, serialize: bool = True) -> ThreadingHTTPServer:
    """Build the server without starting it. `serialize=False` leaves locking to the adapter."""
    server = ThreadingHTTPServer(("127.0.0.1", port), _handler(_State(adapter, token, serialize)))
    server.daemon_threads = True
    return server


def serve(adapter: Adapter, port: int, token: str, serialize: bool = True) -> None:
    """Serve the contract on 127.0.0.1:port until the process is stopped."""
    server = make_server(adapter, port, token, serialize)
    print(f"adapter ready on 127.0.0.1:{port}", flush=True)
    server.serve_forever()
