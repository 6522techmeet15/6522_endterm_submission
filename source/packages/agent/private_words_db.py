"""Words the user always wants hidden from a hosted model (a family name, an employer, a city), kept in general.db
(general_db.py) on this computer. The page's Settings > Private words reads and replaces the whole list through the
chat server's /private-words endpoint (token and origin checked like /chat); no agent tool can reach it.

Every user message, tool result and earlier answer a hosted model reads has these words hidden as "[PRIVATE]"
(span_reader/redaction.py), whatever the span tagger reads. The words are never logged, only counts.
"""

from __future__ import annotations

import re
import sqlite3
import time
from contextlib import closing
from typing import Any

from general_db import connect
from records import RECORDS

__all__ = ["MAX_WORDS", "MAX_WORD_LEN", "PrivateWordsError", "check_words", "load", "replace"]
#: The same limits as the page (apps/web/src/features/settings/lib/private-words.ts).
MAX_WORDS = 100
MAX_WORD_LEN = 40
#: Words the assistant must read to do anything (eth, wei, me...): the names a contact may not have either.
_RESERVED = frozenset(word.lower() for word in RECORDS.contact.reserved_names)
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")

_SCHEMA = """
CREATE TABLE IF NOT EXISTS private_words (
    position   INTEGER PRIMARY KEY,
    word       TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
"""


class PrivateWordsError(ValueError):
    """The request does not describe a valid list. The message is safe to show."""


def _connect() -> sqlite3.Connection:
    return connect(_SCHEMA)


def check_words(raw: Any) -> list[str]:
    """The list as stored: each word trimmed with its spaces collapsed, duplicates (any case) dropped. Refuses the
    whole list on any bad entry."""
    if not isinstance(raw, list):
        # error-message-ok: shape check on the page's own request; the page shows its own message
        raise PrivateWordsError("words must be an array")
    if len(raw) > MAX_WORDS:
        # error-message-ok: shape check on the page's own request; the page shows its own message
        raise PrivateWordsError(f"at most {MAX_WORDS} words")
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, str) or _CONTROL.search(item):
            # error-message-ok: shape check on the page's own request; the page shows its own message
            raise PrivateWordsError("each word must be a single line of text")
        word = " ".join(item.split())
        if len(word) < 2 or len(word) > MAX_WORD_LEN or not any(c.isalpha() for c in word):
            # error-message-ok: shape check on the page's own request; the page shows its own message
            raise PrivateWordsError(f"each word must be 2 to {MAX_WORD_LEN} characters, with a letter")
        if word.lower() in _RESERVED:
            # error-message-ok: shape check on the page's own request; the page shows its own message
            raise PrivateWordsError("a reserved word (a currency or a word like 'me') cannot be hidden")
        if word.lower() not in seen:
            seen.add(word.lower())
            out.append(word)
    return out


def load() -> list[str]:
    """The saved words in saved order; none when nothing was saved."""
    with closing(_connect()) as conn:
        return [word for (word,) in conn.execute("SELECT word FROM private_words ORDER BY position").fetchall()]


def replace(words: Any) -> int:
    """Replaces the whole list in one transaction."""
    clean = check_words(words)
    now = int(time.time())
    with closing(_connect()) as conn, conn:
        conn.execute("DELETE FROM private_words")
        conn.executemany(
            "INSERT INTO private_words (position, word, updated_at) VALUES (?, ?, ?)",
            [(i, word, now) for i, word in enumerate(clean)],
        )
    return len(clean)
