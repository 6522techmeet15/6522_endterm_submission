"""Checked documents, kept in general.db (general_db.py): the reader's verdict and the document's
visible text, stored once when the document is uploaded, then read by the model through the
read_document tool whenever a message needs it. The PDF itself is never stored, only the text the
reader kept after its checks. Text that shows a seed phrase or key is never stored (the reader rejects
such a document first; put refuses it too).

Who writes what:
- the document reader puts each checked document here (POST /documents on the chat server, with
  its own token, DOCUMENT_STORE_TOKEN), never the page: the page never sees a document's text;
- the page confirms a FLAG ("Continue anyway"), reads a document's payment values and the cut-outs of
  where they show (never its text)
  and deletes a chat's documents when the chat is deleted;
- the chat server adds a document's text to the model's copy of a read_document result.

Every message that reads a document is added to ``document_prompts``. Deleting a chat deletes its
documents and those messages. Document text and prompts are never logged.
"""

from __future__ import annotations

import base64
import json
import re
import sqlite3
import time
from contextlib import closing
from decimal import Decimal, InvalidOperation
from typing import Any

from general_db import connect
from llm_guardrails.secret_detection import document_secret

#: The reader's random 128-bit ids, and the page's chat ids (session-store.ts newSessionId).
_DOC_ID = re.compile(r"^[0-9a-f]{32}$")
_CHAT_ID = re.compile(r"^[0-9a-z-]{1,64}$")
_ADDRESS = re.compile(r"^0x[0-9a-fA-F]{40}$")
VERDICTS = frozenset({"PASS", "FLAG", "REJECT"})
#: Above the reader's page limit (20) and a generous cap on one page's text.
MAX_PAGES = 25
MAX_PAGE_CHARS = 200_000
MAX_INTENT_DOCUMENTS = 3
MAX_FINDINGS = 200
MAX_VALUES = 200
MAX_PROMPT_CHARS = 2_000
MAX_LABEL_CHARS = 200
#: The start of a tag that could end the document's <page> or <pdf> block, open another one, or pass for
#: one of the chat's own tags or untrusted-data markers, in the document's text. Each such `<` becomes
#: `‹` (as document_context.escape_tags does for typed text), so a page cannot close its block and go on
#: as text outside it.
_BLOCK_TAG = re.compile(
    r"<+(?=[ \t\n\r\f\v]*/?[ \t\n\r\f\v]*(?:pdf|page|document|link|pasted|choice)(?![A-Za-z0-9_])"
    r"|[ \t\n\r\f\v]*(?:end_)?untrusted_data)",
    re.IGNORECASE | re.ASCII,
)
#: The reader's cut-outs of a document's payment values (reader/limits.py): how many, how large each
#: and all together, and a box coordinate in a drawn page's pixels.
MAX_CROPS = 40
MAX_CROP_BYTES = 200_000
MAX_CROPS_TOTAL = 2_000_000
MAX_COORDINATE = 25_000_000
MAX_STEP_CHARS = 32
CHECKS = frozenset({"matched", "check_by_eye"})
_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"

_SCHEMA = """
CREATE TABLE IF NOT EXISTS documents (
    id         TEXT PRIMARY KEY,
    chat_id    TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    verdict    TEXT NOT NULL,
    confirmed  INTEGER NOT NULL DEFAULT 0,
    isolation  TEXT NOT NULL,
    findings   TEXT NOT NULL,
    removed    TEXT NOT NULL,
    pages      TEXT NOT NULL,
    payment    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS documents_by_chat ON documents(chat_id);
CREATE TABLE IF NOT EXISTS document_prompts (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    created_at  INTEGER NOT NULL,
    prompt      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS document_prompts_by_document ON document_prompts(document_id);
-- Cut-outs of a drawn page around each payment value (the reader makes them), for the user to compare
-- a value with what the document shows. Never sent to the model.
CREATE TABLE IF NOT EXISTS document_crops (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    number      INTEGER NOT NULL,
    page        INTEGER NOT NULL,
    box         TEXT NOT NULL,
    png         BLOB NOT NULL,
    PRIMARY KEY (document_id, number)
);
-- The pictures a PDF showed, kept by the old reader (#171): nothing reads them.
DROP TABLE IF EXISTS document_images;
"""


class DocumentError(ValueError):
    """A request about documents that cannot be served. ``code`` is a fixed error code; the message is
    safe to show (it never quotes document text)."""

    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code = status, code


def _connect() -> sqlite3.Connection:
    return connect(_SCHEMA)


def check_document_id(value: Any) -> str:
    if not isinstance(value, str) or not _DOC_ID.match(value):
        # error-message-ok: shape check on a request; the page shows its own text per code
        raise DocumentError(400, "BAD_REQUEST", "documentId must be 32 lowercase hex characters")
    return value


def check_chat_id(value: Any) -> str:
    if not isinstance(value, str) or not _CHAT_ID.match(value):
        # error-message-ok: shape check on a request; the page shows its own text per code
        raise DocumentError(400, "BAD_REQUEST", "chatId must be a short lowercase id")
    return value


# ---- what the reader stores --------------------------------------------------------------------


def _short(value: Any, limit: int) -> str:
    if not isinstance(value, str) or len(value) > limit:
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(400, "BAD_REQUEST", "a text field is missing or too long")
    return value


def _findings(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list) or len(raw) > MAX_FINDINGS:
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(400, "BAD_REQUEST", "findings must be a short list")
    out = []
    for f in raw:
        if not isinstance(f, dict) or f.get("severity") not in ("reject", "flag"):
            # error-message-ok: for developers; the page shows its own text for each code
            raise DocumentError(400, "BAD_REQUEST", "a finding is not valid")
        page = f.get("page")
        if page is not None and (not isinstance(page, int) or isinstance(page, bool)):
            # error-message-ok: for developers; the page shows its own text for each code
            raise DocumentError(400, "BAD_REQUEST", "a finding is not valid")
        finding = {"id": _short(f.get("id"), 64), "severity": f["severity"], "page": page,
                   "reason": _short(f.get("reason"), 500)}
        if f.get("step") is not None:  # documents stored before steps have none
            finding["step"] = _short(f["step"], MAX_STEP_CHARS)
        box, crop = f.get("box"), f.get("crop")  # where on the page, and its cut-out (documents only)
        if box is not None:
            if not (isinstance(box, list) and len(box) == 4 and all(_count(v, MAX_COORDINATE) for v in box)
                    and box[0] < box[2] and box[1] < box[3]):
                # error-message-ok: for developers; the page shows its own text for each code
                raise DocumentError(400, "BAD_REQUEST", "a finding is not valid")
            finding["box"] = box
        if crop is not None:
            if not (_count(crop, MAX_CROPS) and crop >= 1):
                # error-message-ok: for developers; the page shows its own text for each code
                raise DocumentError(400, "BAD_REQUEST", "a finding is not valid")
            finding["crop"] = crop
        out.append(finding)
    return out


def _pages(raw: Any) -> dict[str, str]:
    """Page number (as a string, from 1) -> that page's visible text."""
    if not isinstance(raw, dict) or len(raw) > MAX_PAGES:
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(400, "BAD_REQUEST", "pages must map at most 25 page numbers to text")
    out = {}
    for key, text in raw.items():
        if not (isinstance(key, str) and key.isdigit() and 1 <= int(key) <= MAX_PAGES):
            # error-message-ok: for developers; the page shows its own text for each code
            raise DocumentError(400, "BAD_REQUEST", "page numbers must be 1 to 25")
        out[str(int(key))] = _short(text, MAX_PAGE_CHARS)
        if document_secret(out[str(int(key))]) is not None:
            # error-message-ok: for developers; the reader rejects such a document before it is sent
            raise DocumentError(400, "BAD_REQUEST", "a page shows a seed phrase or key")
    return out


def _value_list(raw: Any, name: str) -> list[dict[str, Any]]:
    if not isinstance(raw, list) or len(raw) > MAX_VALUES:
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(400, "BAD_REQUEST", f"{name} must be a short list")
    return raw


def _source(raw: Any) -> None:
    """A value's source: ``check`` (matched / check_by_eye) and ``crop`` (a cut-out's number) when given."""
    if not isinstance(raw, dict):
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(400, "BAD_REQUEST", "a document value's source is not valid")
    crop = raw.get("crop")
    if ("check" in raw and raw["check"] not in CHECKS) or (
            crop is not None and not (_count(crop, MAX_CROPS) and crop >= 1)):
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(400, "BAD_REQUEST", "a document value's check or crop is not valid")


def _payment(raw: Any) -> dict[str, Any]:
    """What code found for paying from the document (reader/documents/values.py): checked for shape only.
    The page treats every value as outside content that needs the user's choice."""
    if not isinstance(raw, dict):
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(400, "BAD_REQUEST", "payment must be an object")
    lines = _value_list(raw.get("lines", []), "lines")
    for line in lines:
        if not (isinstance(line, dict) and isinstance(line.get("payee_address"), str)
                and _ADDRESS.match(line["payee_address"]) and isinstance(line.get("amount"), str)
                and len(line["amount"]) <= 64):
            # error-message-ok: for developers; the page shows its own text for each code
            raise DocumentError(400, "BAD_REQUEST", "a payment line is not valid")
        if "source" in line:
            _source(line["source"])
    fields = _value_list(raw.get("fields", []), "fields")
    candidates = _value_list(raw.get("candidates", []), "candidates")
    for field in fields + candidates:
        if not (isinstance(field, dict) and field.get("name") in ("payee_address", "payee_name", "amount")
                and isinstance(field.get("value"), str) and len(field["value"]) <= 64
                and isinstance(field.get("source"), dict)):
            # error-message-ok: for developers; the page shows its own text for each code
            raise DocumentError(400, "BAD_REQUEST", "a document value is not valid")
        _source(field["source"])
    choice = raw.get("needsUserChoice", False)
    if not isinstance(choice, bool):
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(400, "BAD_REQUEST", "needsUserChoice must be true or false")
    out: dict[str, Any] = {"lines": lines, "fields": fields, "candidates": candidates, "needsUserChoice": choice,
                           "unsafeRows": _unsafe_rows(raw.get("unsafeRows", []), len(lines))}
    for key in ("linesTotal", "statedTotal", "linesNote"):
        value = raw.get(key)
        if value is not None:
            out[key] = _short(value, 64)
    return out


#: Why the reader says a paired row must not be paid as written (reader/payment_values.py unsafe_rows).
UNSAFE_WHY = {"checksum": "its address's capital letters break the address checksum (a typo or a changed letter)",
              "reserved": "its address is a reserved system address, where ETH is lost for good"}


def _unsafe_rows(raw: Any, rows: int) -> list[dict[str, Any]]:
    if not isinstance(raw, list) or not all(
            isinstance(r, dict) and _count(r.get("row"), rows) and r["row"] >= 1 and r.get("why") in UNSAFE_WHY for r in raw):
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(400, "BAD_REQUEST", "unsafeRows is not valid")
    return [{"row": r["row"], "why": r["why"]} for r in raw]


def _count(value: Any, limit: int) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= limit


def _crops(raw: Any) -> list[tuple[int, int, str, bytes]]:
    """The reader's cut-outs: (number, page from 1, box as JSON, png), checked for shape, PNG signature and
    the reader's limits."""
    if not isinstance(raw, list) or len(raw) > MAX_CROPS:
        # error-message-ok: reader-to-server crop validation, mapped to a fixed upload error
        raise DocumentError(400, "BAD_REQUEST", "crops must be a list of at most 40 cut-outs")
    out, numbers = [], set()
    for crop in raw:
        box = crop.get("box") if isinstance(crop, dict) else None
        if not (isinstance(crop, dict) and _count(crop.get("number"), MAX_CROPS) and crop["number"] >= 1
                and crop["number"] not in numbers and _count(crop.get("page"), MAX_PAGES) and crop["page"] >= 1
                and isinstance(box, list) and len(box) == 4 and all(_count(v, MAX_COORDINATE) for v in box)
                and box[0] < box[2] and box[1] < box[3] and isinstance(crop.get("png"), str)):
            # error-message-ok: reader-to-server crop validation, mapped to a fixed upload error
            raise DocumentError(400, "BAD_REQUEST", "a crop is not valid")
        try:
            png = base64.b64decode(crop["png"], validate=True)
        except ValueError:
            png = b""
        if not png.startswith(_PNG_SIGNATURE) or len(png) > MAX_CROP_BYTES:
            # error-message-ok: reader-to-server crop validation, mapped to a fixed upload error
            raise DocumentError(400, "BAD_REQUEST", "a crop's png is not a PNG within its size")
        numbers.add(crop["number"])
        out.append((crop["number"], crop["page"], json.dumps(box), png))
    if sum(len(c[3]) for c in out) > MAX_CROPS_TOTAL:
        # error-message-ok: reader-to-server crop validation, mapped to a fixed upload error
        raise DocumentError(400, "BAD_REQUEST", "the crops are over their total size")
    return out


def put(body: Any, now: float | None = None) -> str:
    """Store one checked document from the reader. Returns its id. A REJECT keeps no text."""
    if not isinstance(body, dict):
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(400, "BAD_REQUEST", "body must be an object")
    doc_id = check_document_id(body.get("documentId"))
    chat_id = check_chat_id(body.get("chatId"))
    verdict = body.get("verdict")
    if verdict not in VERDICTS:
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(400, "BAD_REQUEST", "verdict must be PASS, FLAG or REJECT")
    removed = body.get("removed", {})
    if not isinstance(removed, dict) or not all(isinstance(v, int) and not isinstance(v, bool) for v in removed.values()):
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(400, "BAD_REQUEST", "removed must map names to counts")
    pages = {} if verdict == "REJECT" else _pages(body.get("pages", {}))
    payment = {"lines": [], "fields": [], "candidates": [], "needsUserChoice": False} if verdict == "REJECT" else _payment(body.get("payment", {}))
    crops = _crops(body.get("crops", []))  # a REJECT's are where its findings are
    row = (doc_id, chat_id, int(now if now is not None else time.time()), verdict,
           _short(body.get("isolation"), 32), json.dumps(_findings(body.get("findings", []))),
           json.dumps({str(k)[:32]: v for k, v in removed.items()}), json.dumps(pages), json.dumps(payment))
    with closing(_connect()) as conn, conn:
        try:
            conn.execute("INSERT INTO documents (id, chat_id, created_at, verdict, isolation, findings, removed,"
                         " pages, payment) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", row)
        except sqlite3.IntegrityError:
            # error-message-ok: for developers; the page shows its own text for each code
            raise DocumentError(409, "DOCUMENT_EXISTS", "a document with this id is already stored") from None
        conn.executemany("INSERT INTO document_crops (document_id, number, page, box, png) VALUES (?, ?, ?, ?, ?)",
                         [(doc_id, *crop) for crop in crops])
    return doc_id


# ---- what the page and the model read -------------------------------------------------------------


def _row(conn: sqlite3.Connection, doc_id: str) -> sqlite3.Row:
    conn.row_factory = sqlite3.Row
    row = conn.execute("SELECT * FROM documents WHERE id = ?", (check_document_id(doc_id),)).fetchone()
    if row is None:
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(404, "DOCUMENT_NOT_FOUND", "unknown document")
    return row


def summary(row: sqlite3.Row) -> dict[str, Any]:
    """The verdict as the page shows it. Never the text."""
    return {
        "documentId": row["id"],
        "verdict": row["verdict"],
        "isolation": row["isolation"],
        "findings": json.loads(row["findings"]),
        "removed": json.loads(row["removed"]),
        "reputation": None,
        "confirmed": bool(row["confirmed"]),
        **payment_rows(json.loads(row["payment"] or "{}")),
    }


def payment_rows(payment: dict[str, Any]) -> dict[str, Any]:
    """How many payment rows code paired (reader/lines.py) and which must not be paid as written, for the page's
    "Pay all" button: counts and row numbers, never a value."""
    lines = payment.get("lines") if isinstance(payment, dict) else None
    if not (isinstance(lines, list) and len(lines) >= 2):
        return {"paymentRows": 0, "unsafeRows": []}
    unsafe = payment.get("unsafeRows") or []
    return {"paymentRows": len(lines), "unsafeRows": [{"row": r["row"], "why": r["why"]} for r in unsafe]}


def confirm(doc_id: str) -> dict[str, Any]:
    """"Continue anyway" on a FLAG. A REJECT can never be used."""
    with closing(_connect()) as conn, conn:
        row = _row(conn, doc_id)
        if row["verdict"] == "REJECT":
            # error-message-ok: for developers; the page shows its own text for each code
            raise DocumentError(409, "DOCUMENT_REJECTED", "the document was rejected")
        conn.execute("UPDATE documents SET confirmed = 1 WHERE id = ?", (row["id"],))
        return {**summary(row), "confirmed": True}


def _readable(row: sqlite3.Row) -> None:
    if row["verdict"] == "REJECT":
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(409, "DOCUMENT_REJECTED", "the document was rejected")
    if row["verdict"] == "FLAG" and not row["confirmed"]:
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(409, "FLAG_NOT_CONFIRMED", "the flagged document was not confirmed")


def read_for_page(doc_id: str, prompt: Any, now: float | None = None) -> dict[str, Any]:
    """read_document as the page gets it: the document's payment values (found by code), never its
    text. The message that asked is added to the document's prompts."""
    if not isinstance(prompt, str) or len(prompt) > MAX_PROMPT_CHARS:
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(400, "BAD_REQUEST", "userRequest must be text of at most 2000 characters")
    with closing(_connect()) as conn, conn:
        row = _row(conn, doc_id)
        _readable(row)
        if prompt.strip():
            conn.execute("INSERT INTO document_prompts (document_id, created_at, prompt) VALUES (?, ?, ?)",
                         (row["id"], int(now if now is not None else time.time()), prompt))
        payment = json.loads(row["payment"])
        pages = json.loads(row["pages"])
    return {
        "trust": "untrusted_document",
        "documentId": row["id"],
        "verdict": row["verdict"],
        "pages": len(pages),
        **payment,
    }


def text_for_model(doc_id: str, chat_id: str | None = None) -> str | None:
    """The document's visible text in a <pdf> tag, for the model's copy of a read_document result;
    None when the document is unknown, belongs to another chat than ``chat_id`` (when given) or may not
    be used."""
    try:
        with closing(_connect()) as conn:
            row = _row(conn, doc_id)
            _readable(row)
    except DocumentError:
        return None
    if chat_id is not None and row["chat_id"] != chat_id:
        return None
    body = "\n".join(
        f'<page n="{page["page"]}">\n{page["text"]}\n</page>' for page in _visible_pages(row)
    )
    note = lines_note(json.loads(row["payment"]))
    return f'<pdf id="{row["id"]}" trust="untrusted_document">\n{body}\n</pdf>' + (f"\n{note}" if note else "")


def lines_note(payment: dict[str, Any]) -> str:
    """What code found of a document's payment lines (reader/lines.py), said after its <pdf> block: the model reads
    a long table through placeholders and OCR, and took a correctly paired 50-row invoice for unreadable (live,
    invoice 2041). Counts only: the values stay in the text, where the model takes them from."""
    lines = payment.get("lines")
    if isinstance(lines, list) and len(lines) >= 2:
        total, stated = payment.get("linesTotal"), payment.get("statedTotal")
        if isinstance(total, str) and isinstance(stated, str) and _same_number(total, stated):
            sum_note = "their amounts add up to the total the document states"
        elif isinstance(stated, str):
            sum_note = "their amounts do NOT add up to the total the document states: tell the user before paying"
        else:
            sum_note = "the document states no single total to compare them with"
        note = (
            f"Checked by code, not written in the document: it has {len(lines)} payment rows, each pairing one payee "
            f"address with one ETH amount, and {sum_note}. Every row's address and amount is readable in the text above "
            "(as values or placeholders); none is missing."
        )
        unsafe = payment.get("unsafeRows") or []
        for why, says in UNSAFE_WHY.items():
            rows = [r["row"] for r in unsafe if r.get("why") == why]
            if rows:
                note += (f" Rows {_and(rows)} must not be paid as written: {says}." if len(rows) > 1
                         else f" Row {rows[0]} must not be paid as written: {says}.")
        if unsafe:
            note += (" Leave those rows out of any payment, and tell the user which ones and why in one line; "
                     "they can type a corrected address for one.")
        return note
    if isinstance(payment.get("linesNote"), str):
        return f"Checked by code, not written in the document: its payment rows could not be paired ({payment['linesNote']})."
    return ""


def _and(rows: list[int]) -> str:
    return ", ".join(map(str, rows[:-1])) + f" and {rows[-1]}"


def _same_number(a: str, b: str) -> bool:
    try:
        return Decimal(a) == Decimal(b)
    except InvalidOperation:
        return False


def _visible_pages(row: sqlite3.Row) -> list[dict[str, Any]]:
    pages = json.loads(row["pages"])
    return [
        {"page": int(n), "text": _BLOCK_TAG.sub(lambda m: "‹" * len(m.group()), pages[n])}
        for n in sorted(pages, key=int)
    ]


def intent_documents(chat_id: Any, document_ids: Any) -> list[dict[str, Any]]:
    """The visible text of up to three attached items, in the order requested by the trusted page."""
    chat = check_chat_id(chat_id)
    if not isinstance(document_ids, list) or len(document_ids) > MAX_INTENT_DOCUMENTS:
        # error-message-ok: shape check on a request; the page consumes only the result
        raise DocumentError(400, "BAD_REQUEST", "documentIds must be a list of at most three ids")
    ids = list(dict.fromkeys(check_document_id(doc_id) for doc_id in document_ids))
    out = []
    with closing(_connect()) as conn:
        conn.row_factory = sqlite3.Row
        for doc_id in ids:
            row = conn.execute(
                "SELECT id, verdict, confirmed, pages FROM documents WHERE id = ? AND chat_id = ?", (doc_id, chat)
            ).fetchone()
            if row is not None and (row["verdict"] == "PASS" or (row["verdict"] == "FLAG" and row["confirmed"])):
                out.append({"documentId": row["id"], "pages": _visible_pages(row)})
    return out


def prompts(doc_id: str) -> list[str]:
    """The messages that read a document, oldest first (for tests and a later chat history)."""
    with closing(_connect()) as conn:
        _row(conn, doc_id)
        return [p for (p,) in conn.execute(
            "SELECT prompt FROM document_prompts WHERE document_id = ? ORDER BY rowid", (doc_id,))]


def crop_png(doc_id: str, number: int) -> bytes:
    """One cut-out of a document: of a payment value when the page may read the document (a FLAG once
    confirmed), of where a finding is for any verdict (the user decides with it); 404 when there is none."""
    with closing(_connect()) as conn:
        row = _row(conn, doc_id)
        if number not in {f.get("crop") for f in json.loads(row["findings"])}:
            _readable(row)
        row = conn.execute("SELECT png FROM document_crops WHERE document_id = ? AND number = ?",
                           (doc_id, number)).fetchone()
    if row is None:
        # error-message-ok: for developers; the page shows its own text for each code
        raise DocumentError(404, "CROP_NOT_FOUND", "unknown crop")
    return row[0]


def delete_chat(chat_id: str) -> int:
    """Delete a chat's documents and the messages that read them. Returns how many documents."""
    chat_id = check_chat_id(chat_id)
    with closing(_connect()) as conn, conn:
        return conn.execute("DELETE FROM documents WHERE chat_id = ?", (chat_id,)).rowcount
