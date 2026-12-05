"""Test doubles for the reader: a recording document store and a real reader server on a free port."""


class RecordingStore:
    """Stands in for the chat server's general.db (reader/document_store.py): keeps what it is sent."""

    def __init__(self):
        self.documents: list[dict] = []

    def __call__(self, document: dict) -> None:
        self.documents.append(document)


# ---- a real reader server on a free port, for HTTP tests ------------------------

import contextlib
import http.client
import json
import threading
from http.server import ThreadingHTTPServer

TOKEN = "test-token-0123456789abcdef"  # synthetic
ORIGIN = "http://localhost:5173"


@contextlib.contextmanager
def serve(handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server.server_address[1]
    finally:
        server.shutdown()
        server.server_close()


CHAT_ID = "chat-test-1"


def call(port: int, method: str, path: str, body: bytes | dict | None = None, *,
         token: str | None = TOKEN, origin: str | None = ORIGIN,
         content_type: str | None = None, headers: dict | None = None, chat_id: str | None = CHAT_ID):
    """Returns (status, headers (case-insensitive), raw body bytes)."""
    hdrs = dict(headers or {})
    if chat_id is not None:
        hdrs.setdefault("X-Chat-Id", chat_id)
    if isinstance(body, dict):
        body = json.dumps(body).encode()
        hdrs.setdefault("Content-Type", "application/json")
    if content_type:
        hdrs["Content-Type"] = content_type
    if token is not None:
        hdrs["X-Reader-Token"] = token
    if origin is not None:
        hdrs["Origin"] = origin
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=120)
    try:
        conn.request(method, path, body=body, headers=hdrs)
        response = conn.getresponse()
        return response.status, response.headers, response.read()
    finally:
        conn.close()


# ---- the real pipeline: a sandbox that draws PDFs (bwrap or container) and the OCR data ----------

import pytest


def _pipeline_ready() -> bool:
    from reader import sandbox
    from reader.documents import ocr

    return ocr.available() and (sandbox._bwrap_available() or sandbox._container_cli() is not None)


needs_pipeline = pytest.mark.skipif(not _pipeline_ready(), reason="needs bubblewrap or the container image, and the OCR data")
