"""Reader HTTP service on 127.0.0.1 (port: ethps.toml ports.document_reader). Run from the reader folder:

    PYTHONPATH=../../agent uv run python -m reader.server

Every request needs ``X-Reader-Token`` = ``READER_TOKEN`` and a loopback ``Host`` (DNS
rebinding). Browser requests are accepted only from ethps.toml web.origins (the local UI, as for
the chat server); requests without an ``Origin`` header (curl) only need the token. The checks are
shared with the chat server: server_common/http_guard.py. Error bodies are fixed text and never
echo request data or exception details.

This module is the HTTP side only: the guard, /health and the response format. The document
routes (uploads, links, their limits) are in reader/routes.py. The reader keeps no documents: each
checked one is sent to the chat server's general.db (reader/document_store.py).
"""

from __future__ import annotations

import json
import logging
import os
import sys
import time
from http.server import BaseHTTPRequestHandler
from typing import Any, Callable
from urllib.parse import parse_qs, urlsplit

from agent_core import net_log, settings
from agent_core.providers.egress import EgressConfigError, check_setting, load_egress
from agent_core.settings import SettingsError, load_dotenv
from server_common.http_guard import check_request
from server_common.server_process import listen, stop_like_ctrl_c
from server_common.tor_log import start_tor_log

from reader import wasm  # noqa: F401 - tests patch reader.server.wasm
from reader.document_store import Store, send_to_chat_server, store_token
from reader.links import scam_list
from reader.links.check import KNOWN_SITES
from reader.links.reputation import reputation
from reader.models import WorkerResult
from reader.routes import (  # noqa: F401 - MAX_BUSY for tests
    CHAT_ID_HEADER,
    MAX_BUSY,
    MESSAGES,
    Check,
    DocumentRoutes,
    HttpError,
    Reply,
    request_path,
)
from reader.sandbox import detect_level, run_job
from reader.web.typed_link import links_fetchable_default

log = logging.getLogger("reader.server")


def allowed_origins() -> frozenset[str]:
    """ethps.toml web.origins (ETHPS_ALLOWED_ORIGINS overrides it): the same pages as the chat server."""
    return frozenset(settings.get("web.origins"))


TOKEN_HEADER = "X-Reader-Token"
MIN_TOKEN_LEN = 16
READ_TIMEOUT_S: int = settings.get("document_reader.read_timeout_s")  # socket reads per request

# Fixed messages: never request data, document text or exception details.
_MESSAGES = {
    "FORBIDDEN": "Host, origin or token not allowed.",
    "NOT_FOUND": "No such route.",
    **MESSAGES,
}

# Status codes the stdlib may send itself -> our error codes.
_STDLIB_ERRORS = {
    400: "BAD_REQUEST",
    404: "NOT_FOUND",
    405: "METHOD_NOT_ALLOWED",
    408: "REQUEST_TIMEOUT",
    413: "TOO_LARGE",
    414: "TOO_LARGE",
    431: "TOO_LARGE",
    501: "METHOD_NOT_ALLOWED",
    505: "BAD_REQUEST",
}


def create_app(token: str, now: Callable[[], float] = time.time,
               check: Check | None = None,
               run: Callable[[dict, bytes | None], WorkerResult] = run_job,
               rep: Callable[[str], str] = reputation,
               level: Callable[[], str] = detect_level,
               links_fetchable: Callable[[str], bool] | None = None,
               store: Store = send_to_chat_server,
               ) -> type[BaseHTTPRequestHandler]:
    """A handler class bound to one set of document routes.

    ``check`` (uploads), ``run`` (typed links), ``rep``, ``now``, ``level``, ``links_fetchable`` and
    ``store`` are injectable for tests.
    ``links_fetchable(level)``: whether typed links can be fetched. Links always use the
    wasm sandbox, whatever the level (issue #13).
    """
    token_bytes = token.encode("utf-8")
    routes = DocumentRoutes(now=now, check=check, run=run, rep=rep, store=store,
                            links_fetchable=links_fetchable or links_fetchable_default)

    class ReaderHandler(BaseHTTPRequestHandler):
        server_version = "ReaderService"
        sys_version = ""
        timeout = READ_TIMEOUT_S

        # ---- dispatch ----------------------------------------------------------

        def do_OPTIONS(self) -> None:
            # A CORS preflight cannot carry the token; Host and Origin are still checked.
            if check_request(self.headers, port=self.server.server_address[1], origins=allowed_origins(),
                             token_header=TOKEN_HEADER, token=token_bytes, needs_token=False):
                self._error(403, "FORBIDDEN")
                return
            self.send_response(204)
            self._cors()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:
            self._handle("GET")

        def do_POST(self) -> None:
            self._handle("POST")

        def do_PUT(self) -> None:
            self._handle("PUT")

        def do_DELETE(self) -> None:
            self._handle("DELETE")

        def do_PATCH(self) -> None:
            self._handle("PATCH")

        def do_HEAD(self) -> None:
            self._handle("HEAD")

        def _handle(self, method: str) -> None:
            try:
                self._guard()
                reply = self._route(method)
            except HttpError as err:  # the guard, /health or an unknown route
                self._error(err.status, err.code, err.retry_after)
                return
            except Exception as exc:  # noqa: BLE001 - never leak details
                # The method and the error's class only: paths carry document IDs, messages may carry text (#353).
                log.error("%s request: 500 %s", method, type(exc).__name__)
                self._error(500, "INTERNAL")
                return
            if reply.status >= 400:
                self.close_connection = True  # the body may be unread
            self._write(reply.status, reply.payload, reply.headers)

        def _guard(self) -> None:
            # One code for every refusal: the reason is not told to a page that may be foreign.
            if check_request(self.headers, port=self.server.server_address[1], origins=allowed_origins(),
                             token_header=TOKEN_HEADER, token=token_bytes):
                raise HttpError(403, "FORBIDDEN")

        def _route(self, method: str) -> Reply:
            if request_path(self) == "/debug/network":
                if not net_log.enabled():
                    raise HttpError(404, "NOT_FOUND")
                query = parse_qs(urlsplit(self.path).query).get("since") or ["0"]
                host, port = self.server.server_address[:2]
                return Reply(200, {
                    "server": {"name": "Document reader", "address": f"{host}:{port}", "pid": os.getpid()},
                    "egress": {"route": load_egress().describe(), "tor": net_log.tor_check},
                    "entries": net_log.since(int(query[0]) if query[0].isdigit() else 0),
                })  # fmt: skip
            if request_path(self) == "/health":  # `ethps start` checks that the reader on the port is this one
                if method != "GET":
                    raise HttpError(405, "METHOD_NOT_ALLOWED")
                return Reply(200, {"status": "ok"})
            if not routes.serves(self):
                raise HttpError(404, "NOT_FOUND")
            return routes.handle(self, method)

        # ---- responses -------------------------------------------------------------

        def _error(self, status: int, code: str, retry_after: int | None = None) -> None:
            self.close_connection = True  # the body may be unread
            extra = {"Retry-After": str(retry_after)} if retry_after is not None else {}
            self._write(status, {"error": {"code": code, "message": _MESSAGES[code]}}, extra)

        def send_error(self, code: int, message: str | None = None,
                       explain: str | None = None) -> None:
            """Errors raised by the stdlib (malformed request line or headers, unknown
            method, timeouts) use the same fixed JSON shape and never echo the request."""
            if getattr(self, "request_version", "HTTP/0.9") == "HTTP/0.9":  # unparsed: send headers
                self.request_version = "HTTP/1.0"
            self._error(code, _STDLIB_ERRORS.get(code, "BAD_REQUEST"))

        def _write(self, status: int, payload: dict[str, Any], extra: dict[str, str] | None = None) -> None:
            data = json.dumps(payload).encode("utf-8")
            if getattr(self, "path", "").split("?", 1)[0] != "/debug/network":
                net_log.inbound("Document reader", getattr(self, "command", "?"), getattr(self, "path", ""),
                                self.client_address, self.server.server_address, status)  # fmt: skip
            self.send_response(status)
            self._cors()
            for name, value in (extra or {}).items():
                self.send_header(name, value)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            if getattr(self, "command", None) != "HEAD":
                self.wfile.write(data)

        def _cors(self) -> None:
            headers = getattr(self, "headers", None)  # absent if the request line was bad
            origin = headers.get("Origin") if headers is not None else None
            if origin in allowed_origins():
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Access-Control-Allow-Headers", f"Content-Type, {TOKEN_HEADER}, {CHAT_ID_HEADER}")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Vary", "Origin")

        def log_message(self, format: str, *args: object) -> None:
            return  # paths carry document IDs; keep them out of logs

    return ReaderHandler


def main() -> None:
    stop_like_ctrl_c()  # so the `finally` below also runs on SIGTERM and SIGHUP
    load_dotenv()
    try:
        settings.validate()  # a wrong setting stops the reader now, not on the first document
    except SettingsError as error:
        sys.exit(f"{error} Refusing to start.")
    try:
        check_setting()  # a proxy setting that cannot be used never means "open links directly" (#260)
    except EgressConfigError as error:
        sys.exit(f"{error} Refusing to start.")
    route = load_egress()
    if settings.get("app.debug"):
        print(f"Debug mode: the Tor log (Tor check) is {start_tor_log('document-reader', route, 'reader')}")
    token = os.environ.get("READER_TOKEN", "")
    if len(token) < MIN_TOKEN_LEN:
        sys.exit(f"READER_TOKEN must be set to at least {MIN_TOKEN_LEN} characters "
                 "(see .env.example). Refusing to start.")
    if store_token() is None:
        sys.exit("DOCUMENT_STORE_TOKEN must be set to at least 16 characters (see .env.example); the chat "
                 "server needs the same value. Refusing to start.")
    server = listen("ports.document_reader", "document reader")
    server.RequestHandlerClass = create_app(token)
    scam_list.start_updater(official=frozenset(KNOWN_SITES))  # the saved copy now; downloads in the background
    try:
        host, port = server.server_address
        print(f"Document reader listening on http://{host}:{port} (isolation: {detect_level()})")
        print(f"Links and link checks: {route.describe()}")  # never the proxy's password
        print(f"Scam site list: {scam_list.describe(scam_list.current())}")
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
