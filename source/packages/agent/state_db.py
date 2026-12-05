"""The page's other saved values in general.db (general_db.py): settings, proposals, permissions and
limit orders, one text value per key, that the page kept in the browser's localStorage before.

The page is the only reader and writer (the chat server's /state routes, token and origin checked like
/contacts). Only the keys below are accepted, each with its own size limit. The page checks every value
again when it reads it, as it did with localStorage.

Values are never logged.
"""

from __future__ import annotations

import re
import sqlite3
import time
from contextlib import closing

from general_db import connect

KB = 1_000
#: Every key the page may save, and the most characters its value may have.
LIMITS: dict[str, int] = {
    "ethps.proposals.v1": 2_000 * KB,
    "ethps.automations.requests.v1": 500 * KB,
    "ethps.preauth.grants.v1": 500 * KB,
    "ethps.automation.enabled.v1": 10,
    "ethps.agent-limit.v1": 10 * KB,
    # Spending budgets (#108, settings/lib/budgets.ts): the budgets, and what was sent in the last week.
    "ethps.budgets.v1": 50 * KB,
    "ethps.spending.v1": 500 * KB,
    "ethps.wallet-source.v1": 100,
    "ethps.mcp.client.v1": 100,
    # The model picker's lists (model-picker.ts): pinned models, added OpenRouter ids, efforts, the cloud route.
    "ethps.models.v1": 20 * KB,
}
#: Limit orders: one key per network (the page's limit-orders.ts).
LIMIT_ORDERS = re.compile(r"^ethps\.limit-orders\.[a-z0-9-]{1,32}\.v1$")
LIMIT_ORDERS_MAX = 1_000 * KB
MAX_VALUE_CHARS = max(*LIMITS.values(), LIMIT_ORDERS_MAX)

_SCHEMA = """
CREATE TABLE IF NOT EXISTS page_state (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
"""


class StateError(ValueError):
    """A request that cannot be served. The message is safe to show (it never quotes a value)."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def _connect() -> sqlite3.Connection:
    return connect(_SCHEMA)


def limit_for(key: str) -> int:
    """The most characters ``key``'s value may have. Refuses a key the page does not save."""
    if key in LIMITS:
        return LIMITS[key]
    if LIMIT_ORDERS.match(key):
        return LIMIT_ORDERS_MAX
    raise StateError(
        404, "The page does not save a value under this name. Reload the page and try again."
    )


def load_all() -> dict[str, str]:
    """Every saved value, by key."""
    with closing(_connect()) as conn:
        return dict(conn.execute("SELECT key, value FROM page_state").fetchall())


def put(key: str, value: object) -> None:
    limit = limit_for(key)
    if not isinstance(value, str):
        raise StateError(400, "The saved value must be text. Reload the page and try again.")
    if len(value) > limit:
        raise StateError(
            413,
            f"The value is too large to save (at most {limit} characters). Remove some old items, then try again.",
        )
    with closing(_connect()) as conn, conn:
        conn.execute(
            "INSERT INTO page_state (key, value, updated_at) VALUES (?, ?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            (key, value, int(time.time())),
        )  # error-message-ok: SQL, not a message


def delete(key: str) -> bool:
    limit_for(key)
    with closing(_connect()) as conn, conn:
        return conn.execute("DELETE FROM page_state WHERE key = ?", (key,)).rowcount > 0
