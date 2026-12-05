"""Chats kept in general.db (general_db.py): each chat is one ordered list of entries (user, assistant,
ethps, card) that the page builds both the screen and the model's context from. A card entry only says
that a card was shown; its state lives with the proposal, and the page reads it from there for both.

The page is the only writer (the chat server's /chats routes, token and origin checked like /contacts).
A user entry never holds the raw prompt, only its redacted form; as a second line of defence any
entry or title holding a private key or seed phrase is refused. A 64-hex value that a tool result in
the same chat reported in a hash field counts as public, as in the model guardrail: a reply that repeats
a transaction hash from an earlier tool call is saved.
Deleting a chat deletes its documents too (documents_db.delete_chat).

Contents are never logged.
"""

from __future__ import annotations

import json
import re
import sqlite3
import time
from collections.abc import Callable, Iterable
from contextlib import closing
from typing import Any

import documents_db
from agent_core import settings
from general_db import connect
from llm_guardrails.secret_detection import collect_public_hashes, secret_in_value

#: ethps.toml [chats].
MAX_CHATS: int = settings.get("chats.max_chats")
MAX_ENTRY_CHARS: int = settings.get("chats.max_entry_chars")
MAX_TITLE_CHARS = 200
MAX_TOOL_CALLS = 32
MAX_CLAIMS = 32
MAX_PASTED_RANGES = 64

#: The page's chat ids (same as documents.chat_id), and its entry and turn ids.
_CHAT_ID = re.compile(r"^[0-9a-z-]{1,64}$")
_ID = re.compile(r"^[0-9A-Za-z_-]{1,64}$")

_SCHEMA = """
CREATE TABLE IF NOT EXISTS chats (
    id         TEXT PRIMARY KEY,
    title      TEXT NOT NULL,
    renamed    INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_entries (
    id       TEXT PRIMARY KEY,
    chat_id  TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    turn_id  TEXT NOT NULL,
    seq      INTEGER NOT NULL,
    at       INTEGER NOT NULL,
    kind     TEXT NOT NULL,
    body     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_entries_by_chat ON chat_entries(chat_id, seq);
"""

_USER_STATUS = frozenset({"running", "ok", "blocked", "failed", "stopped", "local", "off_topic"})
#: entries.ts EthpsEntry: "question" and "pick" are the page's notes on a question card (#553).
_ETHPS_TYPES = frozenset({"info", "warning", "error", "blocked", "correction", "question", "pick"})
_INCOMPLETE = frozenset({"max_tokens", "refusal", "other"})
_CARD_KINDS = frozenset({"transfer", "limit", "wallet"})


class ChatError(ValueError):
    """A chat request that cannot be served. The message is safe to show (it never quotes contents)."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def _bad(message: str) -> ChatError:
    # error-message-ok: shape check on the page's own request; the page shows its own message
    return ChatError(400, message)


def _connect() -> sqlite3.Connection:
    conn = connect(_SCHEMA)
    # The chat's model from the page's picker (model_picker.py), added after the first chats were saved.
    if "model" not in {row[1] for row in conn.execute("PRAGMA table_info(chats)")}:
        conn.execute("ALTER TABLE chats ADD COLUMN model TEXT")
    return conn


#: A chat's model as the page saves it: the pick it sends with each request (model_picker.parse_pick checks it
#: there). Only its shape is checked here.
_MODEL_KEYS = frozenset({"provider", "id", "effort", "think", "label"})
MAX_MODEL_CHARS = 1_000


def _model(value: Any) -> str | None:
    """The chat's model as stored: JSON text, or None to clear it (the app-wide model)."""
    if value is None:
        return None
    if not isinstance(value, dict) or not set(value) <= _MODEL_KEYS or not isinstance(value.get("provider"), str)             or not isinstance(value.get("id"), str):
        raise _bad("model must be an object with a provider and an id")
    text = json.dumps(value, separators=(",", ":"))
    if len(text) > MAX_MODEL_CHARS:
        raise _bad(f"model must be at most {MAX_MODEL_CHARS} characters")
    return text


def check_chat_id(value: Any) -> str:
    if not isinstance(value, str) or not _CHAT_ID.match(value):
        raise _bad("chat id must be 1 to 64 lowercase letters, digits or -")
    return value


def _check_id(value: Any, name: str) -> str:
    if not isinstance(value, str) or not _ID.match(value):
        raise _bad(f"{name} must be 1 to 64 letters, digits, _ or -")
    return value


def _no_secret(value: Any, reported: Callable[[], Iterable[str]] | None = None, keys: bool = True) -> None:
    """Refuses a value holding a secret. ``reported`` gives the hashes known to be public; it is only
    called when the value fails without them, so a save with no 64-hex costs no extra read. ``keys``: look for
    bare 64-hex keys too, in what the user wrote only (secret_detection.py says why, #524)."""
    if secret_in_value(value, keys=keys) is not None and (
        reported is None or secret_in_value(value, reported(), keys=keys) is not None
    ):
        # error-message-ok: the page redacts first; this only refuses what slipped past it
        raise ChatError(400, "This looks like a private key or seed phrase, so it was not saved. Remove it and try again.")


# ---- entries -----------------------------------------------------------------------------------


def _text(value: Any, name: str, required: bool = True) -> str | None:
    if value is None and not required:
        return None
    if not isinstance(value, str):
        raise _bad(f"{name} must be text")
    return value


def _choice(value: Any, allowed: frozenset[str], name: str, required: bool = True) -> str | None:
    if value is None and not required:
        return None
    if value not in allowed:
        raise _bad(f"{name} must be one of {', '.join(sorted(allowed))}")
    return value


def _flag(value: Any, name: str) -> bool | None:
    """An optional mark that is only ever true."""
    if value is None:
        return None
    if value is not True:
        raise _bad(f"{name} must be true when given")
    return True


def _claims(value: Any) -> list[str] | None:
    if value is None:
        return None
    if not isinstance(value, list) or not 0 < len(value) <= MAX_CLAIMS or not all(isinstance(c, str) and 0 < len(c) <= 200 for c in value):
        raise _bad(f"claims must be a list of 1 to {MAX_CLAIMS} texts")
    return value


def _pasted_ranges(value: Any, text: str | None) -> list[list[int]] | None:
    """[start, end) pairs of the typed text that was pasted, in order and apart (#256)."""
    if value is None:
        return None
    ok = isinstance(value, list) and len(value) <= MAX_PASTED_RANGES
    end = 0
    for pair in value if ok else []:
        ok = (isinstance(pair, list) and len(pair) == 2 and all(isinstance(n, int) and not isinstance(n, bool) for n in pair)
              and end <= pair[0] < pair[1] <= len(text or ""))
        if not ok:
            break
        end = pair[1]
    if not ok:
        raise _bad(f"pastedRanges must be at most {MAX_PASTED_RANGES} [start, end] pairs of the text, in order")
    return value


def _tool_call(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict) or set(raw) - {"id", "name", "args", "ok", "result", "forModel"}:
        raise _bad("each tool call has only id, name, args, ok, result and forModel")
    call = {"id": _check_id(raw.get("id"), "a tool call id"), "name": _check_id(raw.get("name"), "a tool name"),
            "args": _text(raw.get("args"), "args")}
    if "ok" in raw:
        if not isinstance(raw["ok"], bool):
            raise _bad("ok must be true or false")
        call["ok"] = raw["ok"]
    for key in ("result", "forModel"):
        if key in raw:
            call[key] = raw[key]
    return call


def _body(kind: Any, raw: dict[str, Any]) -> dict[str, Any]:
    """The kind's own fields, checked. Absent optional fields are left out."""
    if kind == "user":
        redacted = _text(raw.get("redacted"), "redacted")
        fields = {"redacted": redacted,
                  "status": _choice(raw.get("status"), _USER_STATUS, "status"),
                  "reason": _text(raw.get("reason"), "reason", required=False),
                  "origin": _choice(raw.get("origin"), frozenset({"pasted"}), "origin", required=False),
                  "draftPasted": _flag(raw.get("draftPasted"), "draftPasted"),
                  "pastedRanges": _pasted_ranges(raw.get("pastedRanges"), redacted)}
    elif kind == "assistant":
        calls = raw.get("toolCalls")
        if calls is not None and (not isinstance(calls, list) or len(calls) > MAX_TOOL_CALLS):
            raise _bad(f"toolCalls must be a list of at most {MAX_TOOL_CALLS}")
        fields = {"action": _choice(raw.get("action"), frozenset({"tool_call", "final"}), "action"),
                  "by": _choice(raw.get("by"), frozenset({"model", "page"}), "by"),
                  "text": _text(raw.get("text"), "text", required=False),
                  "reasoning": _text(raw.get("reasoning"), "reasoning", required=False),
                  "incomplete": _choice(raw.get("incomplete"), _INCOMPLETE, "incomplete", required=False),
                  "toolCalls": None if calls is None else [_tool_call(c) for c in calls]}
    elif kind == "ethps":
        fields = {"type": _choice(raw.get("type"), _ETHPS_TYPES, "type"), "text": _text(raw.get("text"), "text")}
    elif kind == "card":
        fields = {"card": _choice(raw.get("card"), _CARD_KINDS, "card"), "ref": _check_id(raw.get("ref"), "ref"),
                  "text": _text(raw.get("text"), "text"),
                  "note": _text(raw.get("note"), "note", required=False),
                  "outcome": _text(raw.get("outcome"), "outcome", required=False),
                  "claims": _claims(raw.get("claims"))}
    else:
        raise _bad("kind must be user, assistant, ethps or card")
    if set(raw) - {"id", "turnId", "at", "kind", *fields}:
        raise _bad(f"a {kind} entry has only the fields id, turnId, at, kind, {', '.join(fields)}")
    return {k: v for k, v in fields.items() if v is not None}


def check_entry(raw: Any) -> tuple[str, str, int, str, dict[str, Any]]:
    """(id, turnId, at, kind, body) of a valid entry. Refuses unknown fields and long entries (put_entry refuses secrets)."""
    if not isinstance(raw, dict):
        raise _bad("an entry must be an object")
    at = raw.get("at")
    if not isinstance(at, int) or isinstance(at, bool) or at < 0:
        raise _bad("at must be a time in milliseconds")
    body = _body(raw.get("kind"), raw)
    if len(json.dumps(body)) > MAX_ENTRY_CHARS:
        raise _bad(f"an entry may hold at most {MAX_ENTRY_CHARS} characters (chats.max_entry_chars)")
    return _check_id(raw.get("id"), "id"), _check_id(raw.get("turnId"), "turnId"), at, raw["kind"], body


def _reported_hashes(conn: sqlite3.Connection, chat_id: str, entry_id: str) -> set[str]:
    """The hashes the tool results of this chat's other entries report (collect_public_hashes). Only
    what a tool returned counts: never a tool call's args (the model writes those), any text, or
    another chat. The entry's own saved copy is left out, so an old version cannot vouch for the new."""
    found: set[str] = set()
    for row in conn.execute("SELECT body FROM chat_entries WHERE chat_id = ? AND id != ? AND kind = 'assistant'",
                            (chat_id, entry_id)):
        for call in json.loads(row["body"]).get("toolCalls", []):
            for key in ("result", "forModel"):
                if key in call:
                    collect_public_hashes(call[key], found)
    return found


def _entry(row: sqlite3.Row) -> dict[str, Any]:
    return {"id": row["id"], "turnId": row["turn_id"], "at": row["at"], "kind": row["kind"], **json.loads(row["body"])}


# ---- chats -------------------------------------------------------------------------------------


def _title(value: Any) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > MAX_TITLE_CHARS:
        raise _bad(f"title must be 1 to {MAX_TITLE_CHARS} characters")
    _no_secret(value)
    return value


def _summary(row: sqlite3.Row) -> dict[str, Any]:
    return {"id": row["id"], "title": row["title"], "renamed": bool(row["renamed"]),
            "createdAt": row["created_at"], "updatedAt": row["updated_at"],
            "model": json.loads(row["model"]) if row["model"] else None}


def _now(now: float | None) -> int:
    return int((now if now is not None else time.time()) * 1000)


def _row(conn: sqlite3.Connection, chat_id: str) -> sqlite3.Row:
    conn.row_factory = sqlite3.Row
    row = conn.execute("SELECT * FROM chats WHERE id = ?", (check_chat_id(chat_id),)).fetchone()
    if row is None:
        raise ChatError(404, "This chat is not saved on the chat server any more. Reload the page, then choose another chat.")
    return row


def list_chats() -> list[dict[str, Any]]:
    """Every chat, most recently changed first, without entries."""
    with closing(_connect()) as conn:
        conn.row_factory = sqlite3.Row
        return [_summary(r) for r in conn.execute("SELECT * FROM chats ORDER BY updated_at DESC, rowid DESC")]


def get_chat(chat_id: str) -> dict[str, Any]:
    """The chat with its entries in order."""
    with closing(_connect()) as conn:
        row = _row(conn, chat_id)
        entries = [_entry(r) for r in conn.execute(
            "SELECT * FROM chat_entries WHERE chat_id = ? ORDER BY seq", (row["id"],))]
        return {**_summary(row), "entries": entries}


def create_chat(chat_id: str, title: str, now: float | None = None) -> dict[str, Any]:
    """A new empty chat. Past chats.max_chats, the oldest chats and their documents are deleted."""
    chat_id, title, at = check_chat_id(chat_id), _title(title), _now(now)
    with closing(_connect()) as conn, conn:
        try:
            conn.execute("INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
                         (chat_id, title, at, at))
        except sqlite3.IntegrityError:
            # error-message-ok: the page makes a new random id for every chat
            raise ChatError(409, "A chat with this id is already saved.") from None
        # error-message-ok: SQL, not a message
        old = [r for (r,) in conn.execute(
            "SELECT id FROM chats ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?", (MAX_CHATS,))]
        conn.executemany("DELETE FROM chats WHERE id = ?", [(r,) for r in old])
    for removed in old:
        documents_db.delete_chat(removed)
    return get_chat(chat_id)


_UNSET: Any = object()


def update_chat(chat_id: str, title: Any = None, renamed: Any = None, now: float | None = None,
                model: Any = _UNSET) -> None:
    """Changes the given fields only. `model` None clears the chat's model (it then uses the app-wide one)."""
    changes: dict[str, Any] = {}
    if model is not _UNSET:
        changes["model"] = _model(model)
    if title is not None:
        changes["title"] = _title(title)
    if renamed is not None:
        if not isinstance(renamed, bool):
            raise _bad("renamed must be true or false")
        changes["renamed"] = int(renamed)
    with closing(_connect()) as conn, conn:
        row = _row(conn, chat_id)
        sets = "".join(f"{k} = ?, " for k in changes)
        conn.execute(f"UPDATE chats SET {sets}updated_at = ? WHERE id = ?", (*changes.values(), _now(now), row["id"]))


def delete_chat(chat_id: str) -> bool:
    """Deletes the chat, its entries and its documents. False when no such chat was saved (its
    documents, if any, are still deleted)."""
    chat_id = check_chat_id(chat_id)
    with closing(_connect()) as conn, conn:
        found = conn.execute("DELETE FROM chats WHERE id = ?", (chat_id,)).rowcount > 0
    documents_db.delete_chat(chat_id)
    return found


def put_entry(chat_id: str, entry: Any, now: float | None = None) -> dict[str, Any]:
    """Adds the entry at the end of the chat, or replaces the entry with its id (keeping its place)."""
    entry_id, turn_id, at, kind, body = check_entry(entry)
    with closing(_connect()) as conn, conn:
        row = _row(conn, chat_id)
        _no_secret(body, lambda: _reported_hashes(conn, row["id"], entry_id), keys=kind == "user")
        found = conn.execute("SELECT chat_id, seq FROM chat_entries WHERE id = ?", (entry_id,)).fetchone()
        if found is not None and found["chat_id"] != row["id"]:
            # error-message-ok: the page makes a new random id for every entry
            raise ChatError(409, "An entry with this id is already saved in another chat.")
        # error-message-ok: SQL, not a message
        seq = found["seq"] if found is not None else conn.execute(
            "SELECT COALESCE(MAX(seq), -1) + 1 FROM chat_entries WHERE chat_id = ?", (row["id"],)).fetchone()[0]
        conn.execute("INSERT OR REPLACE INTO chat_entries (id, chat_id, turn_id, seq, at, kind, body) "
                     "VALUES (?, ?, ?, ?, ?, ?, ?)", (entry_id, row["id"], turn_id, seq, at, kind, json.dumps(body)))
        conn.execute("UPDATE chats SET updated_at = ? WHERE id = ?", (_now(now), row["id"]))
    return {"id": entry_id, "turnId": turn_id, "at": at, "kind": kind, **body}
