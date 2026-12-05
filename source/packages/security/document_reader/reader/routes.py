"""The document routes, served by the reader's HTTP server (reader/server.py):

    POST /documents    a PDF (application/pdf), drawn in the sandbox, or a picture (image/png,
                       image/jpeg), read by pictures.wasm only; its first bytes must agree with its type
                       (reader/documents/pipeline.py checks it)
    POST /links        {"url": ...}, a link the user typed

Both need the chat the document belongs to in ``X-Chat-Id``. The reader keeps nothing: each checked
document goes straight to the chat server's general.db (reader/document_store.py), and the page gets
only the verdict, never the text. "Continue anyway", reading a document and deleting a chat's
documents are the chat server's routes.

The server checks every request before it gets here (loopback Host, allowed Origin and
READER_TOKEN: server_common/http_guard.py) and writes each Reply with its CORS headers. Error
bodies are fixed text, {"error": {"code", "message"}} (PRIVATE_CONNECTION adds "reason": "down" or
"unreachable"), and never echo request data, document text or
exception details. New documents and links are limited per minute (rate_limits.documents_per_min);
more get 429 RATE_LIMITED with Retry-After. Uploads and links each take one of
rate_limits.max_concurrent_documents slots, or get 503 BUSY at once.
"""

from __future__ import annotations

import contextlib
import json
import logging
import re
import threading
import time
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler
from typing import Any, Callable, Iterator

from agent_core import settings
from agent_core.providers.egress import PrivateConnectionError, PrivateReason, allow_direct, load_egress, proxy_answers
from llm_guardrails.secret_detection import document_secret
from server_common.http_guard import is_json, media_type
from server_common.rate_limit import SlidingWindow

from reader.document_store import (
    Store,
    StoreUnavailable,
    new_document_id,
    send_to_chat_server,
    stored_document,
    summary,
    with_payment,
)
from reader.documents import findings
from reader.documents.front_door import MEDIA_TYPES, kind_of
from reader.documents.pipeline import check_pdf, check_picture
from reader.limits import MAX_INPUT_BYTES
from reader.links.reputation import reputation
from reader.models import WorkerResult
from reader.sandbox import run_job
from reader.web.typed_link import Run, check_link, links_fetchable_default

log = logging.getLogger("documents")

MAX_JSON_BYTES = 64 * 1024
MAX_URL_LEN = 2048
#: Uploads and links running at once. Each starts a worker (document_reader.sandbox.memory_limit_mb);
#: more would only queue up behind the same CPU, so the rest get BUSY at once instead of a stuck request.
MAX_BUSY: int = settings.get("rate_limits.max_concurrent_documents")
CHAT_ID_HEADER = "X-Chat-Id"
#: The page's chat ids (apps/web/src/features/sessions/lib/session-store.ts newSessionId).
_CHAT_ID = re.compile(r"[0-9a-z-]{1,64}")

# Fixed messages: never request data, document text or exception details.
MESSAGES = {
    "METHOD_NOT_ALLOWED": "Method not allowed.",
    "BAD_REQUEST": "The request body is not valid.",
    "TOO_LARGE": "The request body is too large.",
    "UNSUPPORTED_MEDIA_TYPE": "Send documents as application/pdf, pictures as image/png or image/jpeg (matching the file), and other requests as application/json.",
    "STORE_UNAVAILABLE": "The document was checked but could not be saved: the chat server did not answer.",
    "BUSY": "The document reader is busy with other documents. Try again in a moment.",
    "REQUEST_TIMEOUT": "The request was not received in time.",
    "RATE_LIMITED": "Too many documents and links were checked in the last minute.",
    "INTERNAL": "Internal error.",
    "PRIVATE_CONNECTION": (
        "The private connection that hides your internet address is not working, so the link was not opened. "
        "Try again in a moment, or choose to open it without hiding your address."
    ),
}


# error-message-ok: carries a code only; the page shows its own text for each code
class HttpError(Exception):
    """A refusal with its status and fixed error code (MESSAGES has the text)."""

    def __init__(self, status: int, code: str, retry_after: int | None = None, reason: PrivateReason | None = None):
        super().__init__(code)
        self.status, self.code, self.retry_after = status, code, retry_after
        self.reason = reason  # PRIVATE_CONNECTION only: "down" or "unreachable" (egress.PrivateReason)


@dataclass(frozen=True)
class Reply:
    """What a document route answers; the server writes it. An error closes the connection
    (its request body may be unread)."""

    status: int
    payload: dict[str, Any]
    headers: dict[str, str] = field(default_factory=dict)


#: PRIVATE_CONNECTION with reason "unreachable": Tor works, but the site could not be opened through it (many
#: sites behind Cloudflare or Vercel refuse Tor). The user pastes the page's text instead.
LINK_REFUSED_MESSAGE = (
    "The link could not be opened: the site refuses private connections, or is down. "
    "Copy the text from the page and paste it instead."
)


def error_reply(err: HttpError) -> Reply:
    headers = {"Retry-After": str(err.retry_after)} if err.retry_after is not None else {}
    message = LINK_REFUSED_MESSAGE if err.code == "PRIVATE_CONNECTION" and err.reason == "unreachable" else MESSAGES[err.code]
    error: dict[str, Any] = {"code": err.code, "message": message}
    if err.reason is not None:
        error["reason"] = err.reason
    return Reply(err.status, {"error": error}, headers)


def _proxy_reason() -> PrivateReason:
    """Why the fetch worker could not open a link through the proxy: "down" (it does not answer: Tor is not
    running) or "unreachable" (it answers, but could not reach the site, which may be down or refuse Tor)."""
    proxy = load_egress().proxy_url
    return "unreachable" if proxy and proxy_answers(proxy) else "down"


def request_path(request: BaseHTTPRequestHandler) -> str:
    """The path as sent: the stdlib rewrites a leading "//" in request.path."""
    parts = request.requestline.split()
    return (parts[1] if len(parts) == 3 else request.path).split("?", 1)[0]


class DocumentRoutes:
    """The two checking routes. ``check``, ``run``, ``rep``, ``now``, ``links_fetchable`` and ``store``
    are injectable for tests: ``check`` checks an uploaded file (bytes, kind), ``run`` a typed link, and
    ``store`` sends a checked document to the chat server."""

    def __init__(self, *, now: Callable[[], float] = time.time, check: Check | None = None, run: Run = run_job,
                 rep: Callable[[str], str] = reputation,
                 links_fetchable: Callable[[str], bool] = links_fetchable_default,
                 store: Store = send_to_chat_server):
        self._check = check or check_upload
        self._run, self._rep, self._links_fetchable, self._store = run, rep, links_fetchable, store
        self._busy = threading.BoundedSemaphore(MAX_BUSY)
        # New documents and links per minute (ethps.toml), for this set of routes.
        self._window = SlidingWindow(settings.get("rate_limits.documents_per_min"), 60, now)

    def serves(self, request: BaseHTTPRequestHandler) -> bool:
        return request_path(request) in ("/documents", "/links")

    def handle(self, request: BaseHTTPRequestHandler, method: str) -> Reply:
        """The answer to a request on one of these routes (serves() was true)."""
        try:
            return Reply(200, self._route(request, method))
        except HttpError as err:
            return error_reply(err)
        except Exception as exc:  # noqa: BLE001 - never leak details
            # The type only: an exception's text can quote the document.
            log.error("%s %s: 500 %s", method, request_path(request), type(exc).__name__)
            return error_reply(HttpError(500, "INTERNAL"))

    def _route(self, request: BaseHTTPRequestHandler, method: str) -> dict[str, Any]:
        if method != "POST":
            raise HttpError(405, "METHOD_NOT_ALLOWED")
        chat_id = request.headers.get(CHAT_ID_HEADER) or ""
        if not _CHAT_ID.fullmatch(chat_id):
            raise HttpError(400, "BAD_REQUEST")
        # Checked before the body is read: a refused request starts no sandbox. The per-minute
        # limit first, then a slot, as the chat server does.
        allowed, retry_after = self._window.allow()
        if not allowed:
            raise HttpError(429, "RATE_LIMITED", retry_after)
        with self._slot():
            if request_path(request) == "/documents":
                result, rep = self._upload(request), None
            else:
                result, rep = self._link(request)
            return self._keep(chat_id, result, rep)

    def _keep(self, chat_id: str, result: WorkerResult, rep: str | None) -> dict[str, Any]:
        """Send the checked document to the chat server; the page gets the verdict only."""
        result = with_payment(without_secrets(result))  # worked out once, for the store and the summary
        doc_id = new_document_id()
        try:
            self._store(stored_document(doc_id, chat_id, result))
        except StoreUnavailable as exc:
            log.warning("document not stored: %s", exc)  # fixed reasons only, never text
            raise HttpError(502, "STORE_UNAVAILABLE") from None
        return summary(doc_id, result, rep)

    @contextlib.contextmanager
    def _slot(self) -> Iterator[None]:
        """One of MAX_BUSY slots for expensive work, or 503 BUSY at once."""
        if not self._busy.acquire(blocking=False):
            raise HttpError(503, "BUSY")
        try:
            yield
        finally:
            self._busy.release()

    # ---- routes --------------------------------------------------------------

    def _upload(self, request: BaseHTTPRequestHandler) -> WorkerResult:
        kind = MEDIA_TYPES.get(media_type(request.headers.get("Content-Type")) or "")
        if kind is None:
            raise HttpError(415, "UNSUPPORTED_MEDIA_TYPE")
        body = _body(request, MAX_INPUT_BYTES)
        # The file's own first bytes must say the same as its type, or nothing reads it.
        if kind_of(body) != kind:
            raise HttpError(415, "UNSUPPORTED_MEDIA_TYPE")
        return self._check(body, kind)

    def _link(self, request: BaseHTTPRequestHandler) -> tuple[WorkerResult, str | None]:
        """``allowDirect``: the user clicked "Open without hiding my address" for this link (#260). Without
        it, a link the proxy could not reach is 503 PRIVATE_CONNECTION, and nothing is kept."""
        body = _json(request)
        url, direct = body.get("url"), body.get("allowDirect", False)
        if not isinstance(url, str) or not url.strip() or len(url) > MAX_URL_LEN or not isinstance(direct, bool):
            raise HttpError(400, "BAD_REQUEST")
        try:
            with allow_direct(direct):
                result, rep = check_link(url, self._run, self._rep, self._links_fetchable)
        except PrivateConnectionError as error:
            raise HttpError(503, "PRIVATE_CONNECTION", reason=error.reason) from None
        if any(f.id == "private_connection" for f in result.findings):
            raise HttpError(503, "PRIVATE_CONNECTION", reason=_proxy_reason())
        return result, rep


def without_secrets(result: WorkerResult) -> WorkerResult:
    """A PDF, picture or web page that shows a seed phrase or key is rejected before anything of it is kept."""
    found = [findings.secret(page, kind) for page, text in sorted(result.visible_text.items())
             if (kind := document_secret(text)) is not None]
    if not found:
        return result
    return result.model_copy(update={"verdict": "REJECT", "findings": [*result.findings, *found],
                                     "visible_text": {}, "payment": None, "crops": []})


#: Checks an uploaded file: (bytes, "pdf" | "png" | "jpeg") -> the result.
Check = Callable[[bytes, str], WorkerResult]


def check_upload(data: bytes, kind: str) -> WorkerResult:
    return check_pdf(data) if kind == "pdf" else check_picture(data, kind)


# ---- bodies ----------------------------------------------------------------


def _body(request: BaseHTTPRequestHandler, limit: int) -> bytes:
    try:
        length = int(request.headers.get("Content-Length") or "")
    except ValueError:
        raise HttpError(400, "BAD_REQUEST") from None
    if length > limit:
        raise HttpError(413, "TOO_LARGE")
    if length <= 0:
        raise HttpError(400, "BAD_REQUEST")
    try:
        data = request.rfile.read(length)
    except TimeoutError:
        raise HttpError(408, "REQUEST_TIMEOUT") from None
    if len(data) != length:
        raise HttpError(400, "BAD_REQUEST")
    return data


def _json(request: BaseHTTPRequestHandler) -> dict[str, Any]:
    if not is_json(request.headers.get("Content-Type")):
        raise HttpError(415, "UNSUPPORTED_MEDIA_TYPE")
    try:
        value = json.loads(_body(request, MAX_JSON_BYTES))
    except (ValueError, RecursionError):
        raise HttpError(400, "BAD_REQUEST") from None
    if not isinstance(value, dict):
        raise HttpError(400, "BAD_REQUEST")
    return value
