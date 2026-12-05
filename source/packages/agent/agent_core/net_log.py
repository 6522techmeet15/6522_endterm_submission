"""Debug mode (app.debug) only: every HTTP request this server sends or answers, for the page's
Agent communication tab (GET /debug/network on the chat server and the document reader).

Kept in memory only (the last MAX_ENTRIES), never written to a file or the terminal, and empty unless
debug mode is on. An outgoing request keeps its URL, the address it connected to (the proxy's when it
goes through one), its route, status, time, headers and the exact request and response bodies (cut at
MAX_BODY). Keys are removed: Authorization, X-Api-Key, cookies and key-like URL parameters.
"""

from __future__ import annotations

import itertools
import json
import threading
import time
from collections import deque
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from agent_core import settings

MAX_ENTRIES = 500
MAX_BODY = 200_000

_SECRET_HEADERS = frozenset({"authorization", "proxy-authorization", "x-api-key", "api-key", "cookie", "set-cookie", "x-goog-api-key"})
_SECRET_PARAMS = frozenset({"key", "api_key", "apikey", "token", "access_token"})

_entries: deque[dict[str, Any]] = deque(maxlen=MAX_ENTRIES)
_lock = threading.Lock()
_seq = itertools.count(1)
#: The last Tor check (server_common/tor_log.py): whether the proxy is Tor and the exit address sites see.
tor_check: dict[str, Any] | None = None


def enabled() -> bool:
    try:
        return bool(settings.get("app.debug"))
    except Exception:  # noqa: BLE001 - settings not loaded (tests, scripts): off
        return False


def record(entry: dict[str, Any]) -> None:
    if not enabled():
        return
    with _lock:
        _entries.append({"seq": next(_seq), "at": time.time() * 1000, **entry})


def since(seq: int) -> list[dict[str, Any]]:
    with _lock:
        return [e for e in _entries if e["seq"] > seq]


def safe_url(url: str) -> str:
    """The URL without a password or key-like query parameters."""
    parts = urlsplit(url)
    netloc = parts.netloc.rsplit("@", 1)[-1]
    query = urlencode([(k, "(removed)" if k.lower() in _SECRET_PARAMS else v) for k, v in parse_qsl(parts.query, keep_blank_values=True)])
    return urlunsplit((parts.scheme, netloc, parts.path, query, ""))


def _headers(headers: Any) -> dict[str, str]:
    return {k: "(removed)" if k.lower() in _SECRET_HEADERS else v for k, v in headers.items()}


def body(raw: bytes | str | None) -> Any:
    """The exact body: parsed JSON when it is JSON, else the text (cut at MAX_BODY)."""
    if raw is None:
        return None
    text = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else raw
    if len(text) > MAX_BODY:
        return f"{text[:MAX_BODY]}… (cut: {len(text)} characters)"
    try:
        return json.loads(text) if text else None
    except ValueError:
        return text


def _peer(response: Any) -> str | None:
    stream = response.extensions.get("network_stream")
    try:
        addr = stream.get_extra_info("server_addr") if stream is not None else None
    except Exception:  # noqa: BLE001 - a transport without it (tests, mocks)
        return None
    if not addr:
        return None
    host, port = addr[0], addr[1]
    return f"[{host}]:{port}" if ":" in str(host) else f"{host}:{port}"


def _request_body(request: Any) -> Any:
    try:
        return body(request.content)
    except Exception:  # noqa: BLE001 - a streamed request body
        return "(streamed)"


def _entry(response: Any, service: str, route: str, response_body: Any) -> dict[str, Any]:
    request = response.request
    started = request.extensions.get("ethps_started")
    from agent_core.providers.fallback import (
        _request_id,  # the chat request (#N), when there is one
    )

    return {
        "dir": "out",
        "service": service,
        "route": route,
        "request_id": _request_id.get(),
        "method": request.method,
        "url": safe_url(str(request.url)),
        "host": request.url.host,
        "peer": _peer(response),
        "http": response.http_version,
        "status": response.status_code,
        "ms": round((time.perf_counter() - started) * 1000, 1) if started else None,
        "request_headers": _headers(request.headers),
        "request_body": _request_body(request),
        "response_headers": _headers(response.headers),
        "response_body": response_body,
    }


def hooks(service: str, route: str, *, sync: bool = False, bodies: bool = True) -> dict[str, list[Any]]:
    """httpx event hooks that record each request of a client. `route`: "direct" or the proxy's description.
    bodies=False for clients that read a response in parts (a page that may be huge): no response body."""
    if sync:

        def on_request(request: Any) -> None:
            request.extensions["ethps_started"] = time.perf_counter()

        def on_response(response: Any) -> None:
            if enabled():
                if bodies:
                    response.read()
                record(_entry(response, service, route, body(response.content) if bodies else "(not kept: read in parts)"))

        return {"request": [on_request], "response": [on_response]}

    async def a_request(request: Any) -> None:
        request.extensions["ethps_started"] = time.perf_counter()

    async def a_response(response: Any) -> None:
        if enabled():
            if bodies:
                await response.aread()
            record(_entry(response, service, route, body(response.content) if bodies else "(not kept: read in parts)"))

    return {"request": [a_request], "response": [a_response]}


def failed(service: str, route: str, method: str, url: str, error: BaseException) -> None:
    """A request that got no response (refused, timed out, the proxy unreachable)."""
    record({"dir": "out", "service": service, "route": route, "method": method, "url": safe_url(url), "error": type(error).__name__})


def inbound(server: str, method: str, path: str, client: Any, local: Any, status: int, ms: float | None = None) -> None:
    """A request this server answered: who asked (address and port), which path, the status."""
    record({
        "dir": "in", "service": server, "method": method, "url": path.split("?", 1)[0],
        "client": f"{client[0]}:{client[1]}" if client else None, "local": f"{local[0]}:{local[1]}" if local else None,
        "status": status, "ms": ms,
    })  # fmt: skip
