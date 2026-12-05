"""Where a checked document goes: the chat server's general.db, sent straight from the reader.

The reader keeps nothing itself. After the checks, it sends the verdict and, unless the document was
rejected, its visible text, the payment values code found in it and the cut-outs of where they show
(reader/documents/values.py) to the chat server's POST /documents, with DOCUMENT_STORE_TOKEN. The page gets only the verdict, never the
text. The chat server stores it in general.db for the chat it was uploaded to; the model reads it
there through the read_document tool.
"""

from __future__ import annotations

import base64
import os
import secrets
from typing import Any, Callable

import httpx
from agent_core import settings

from reader.models import WorkerResult
from reader.payment_values import payment_values

TOKEN_ENV = "DOCUMENT_STORE_TOKEN"
TOKEN_HEADER = "X-Document-Store-Token"
MIN_TOKEN_LEN = 16
TIMEOUT_S = 10.0
#: The chat server's limits on a stored finding (packages/agent/documents_db.py).
MAX_FINDINGS = 200
MAX_REASON_CHARS = 500
MAX_ID_CHARS = 64

#: Sends one document to the chat server; raises StoreUnavailable when it cannot be stored.
Store = Callable[[dict[str, Any]], None]


# error-message-ok: carries no text for the user; the route answers with its fixed STORE_UNAVAILABLE code
class StoreUnavailable(Exception):
    """The chat server did not store the document."""


def chat_server_url() -> str:
    """The chat server on this computer (ports.chat_server; `ethps start` passes a moved port)."""
    return f"http://127.0.0.1:{settings.get('ports.chat_server')}"


def store_token() -> str | None:
    token = os.environ.get(TOKEN_ENV, "")
    return token if len(token) >= MIN_TOKEN_LEN else None


def send_to_chat_server(document: dict[str, Any]) -> None:
    """POST the document to the chat server. Never through a proxy: it is on this computer."""
    token = store_token()
    if token is None:
        raise StoreUnavailable("DOCUMENT_STORE_TOKEN is not set")
    try:
        response = httpx.post(f"{chat_server_url()}/documents", json=document,
                              headers={TOKEN_HEADER: token}, timeout=TIMEOUT_S, trust_env=False)
    except httpx.HTTPError as exc:
        raise StoreUnavailable("chat server not reachable") from exc
    if response.status_code != 200:
        raise StoreUnavailable(f"chat server answered {response.status_code}")


def new_document_id() -> str:
    """A random 128-bit id, as the chat server expects."""
    return secrets.token_hex(16)


def with_payment(result: WorkerResult) -> WorkerResult:
    """`result` with its payment values: a document's come checked from the worker (reader/documents/values.py); a web
    page has none yet, and gets them from its visible text here, once, for the store and the page's summary. A REJECT
    has none. Linear in the text (regular expressions over each line)."""
    if result.verdict == "REJECT" or result.payment is not None:
        return result
    return result.model_copy(update={"payment": payment_values({page + 1: text for page, text in result.visible_text.items()})})


def stored_document(doc_id: str, chat_id: str, result: WorkerResult) -> dict[str, Any]:
    """The body of POST /documents on the chat server. Pages are numbered from 1, as people do."""
    pages = {page + 1: text for page, text in result.visible_text.items()}
    body: dict[str, Any] = {
        "documentId": doc_id,
        "chatId": chat_id,
        "verdict": result.verdict,
        "isolation": result.isolation,
        "findings": [stored_finding(f.model_dump(mode="json")) for f in result.findings[:MAX_FINDINGS]],
        "removed": dict(result.removed),
    }
    if result.verdict != "REJECT":
        body["pages"] = {str(page): text for page, text in pages.items()}
        # A document's values come checked, with cut-outs (reader/documents/values.py); a web page's from its text.
        body["payment"] = result.payment if result.payment is not None else payment_values(pages)
    # Cut-outs of the payment values and of where each finding is (a REJECT has the findings' only).
    body["crops"] = [{"number": c.number, "page": c.page, "box": list(c.box),
                      "png": base64.b64encode(c.png).decode("ascii")} for c in result.crops]
    return body


def stored_finding(finding: dict[str, Any]) -> dict[str, Any]:
    """A finding within the chat server's limits (documents_db): it refuses the whole document for one long text."""
    reason = finding.get("reason") or ""
    if len(reason) > MAX_REASON_CHARS:
        reason = reason[: MAX_REASON_CHARS - 1].rstrip() + "…"
    return {**finding, "id": str(finding.get("id", ""))[:MAX_ID_CHARS], "reason": reason}


def summary(doc_id: str, result: WorkerResult, reputation: str | None = None) -> dict[str, Any]:
    """What the page gets: the verdict and why, and how many payment rows code paired and which must not be paid
    as written (counts and row numbers, for the page's "Pay all" button; the values reach the page only through
    read_document). No visible text, ever. A web page's values must be worked out first (with_payment)."""
    payment = result.payment or {}
    lines = payment.get("lines") if result.verdict != "REJECT" else None
    rows = len(lines) if isinstance(lines, list) and len(lines) >= 2 else 0
    return {
        "documentId": doc_id,
        "verdict": result.verdict,
        "isolation": result.isolation,
        "findings": [f.model_dump(mode="json") for f in result.findings],
        "removed": dict(result.removed),
        "reputation": reputation,
        "paymentRows": rows,
        "unsafeRows": [{"row": r["row"], "why": r["why"]} for r in payment.get("unsafeRows") or []] if rows else [],
    }
