"""Transaction activity: every transfer, swap and token approval the assistant proposed, and what
became of it (blocked by checks, approved, sent, confirmed, failed, cancelled...).

Kept in general.db with the contacts (general_db.py), one row per proposal, updated
as its state changes. The page writes a row from the access controller's own record after each change;
the server checks its shape, with the kinds, states and field limits it shares with the page
(records.py). It is a record for the user to read in Settings: nothing reads it back into a decision,
and it is never sent to the model. Row contents are never logged.
"""

from __future__ import annotations

import re
import sqlite3
import time
from contextlib import closing
from typing import Any

from agent_core import settings
from agent_core.networks import network_for
from contacts_db import ContactsError
from general_db import connect, connect_read_only, missing_table
from records import RECORDS

MAX_LIST: int = settings.get("contacts.activity_max_list")

KINDS = frozenset(RECORDS.activity.kinds)
STATES = frozenset(RECORDS.activity.states)

_ID = re.compile(r"^[A-Za-z0-9-]{1,64}$")
_ADDRESS = re.compile(r"^0x[0-9a-fA-F]{40}$")
_TX_HASH = re.compile(r"^0x[0-9a-fA-F]{64}$")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")

# Text fields: the most characters each may hold.
_TEXT_LIMITS: dict[str, int] = RECORDS.activity.max_text.model_dump()

_SCHEMA = """
CREATE TABLE IF NOT EXISTS activity (
    id             TEXT PRIMARY KEY,
    network        TEXT NOT NULL,
    chain_id       INTEGER NOT NULL,
    kind           TEXT NOT NULL,
    state          TEXT NOT NULL,
    title          TEXT NOT NULL,
    amount         TEXT NOT NULL,
    asset          TEXT NOT NULL,
    recipient      TEXT NOT NULL,
    recipient_name TEXT NOT NULL,
    tx_hash        TEXT NOT NULL,
    reason         TEXT NOT NULL,
    created_at     TEXT NOT NULL,
    updated_at     INTEGER NOT NULL,
    account        TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS activity_by_network ON activity (network, created_at);
"""

_FIELDS = (
    "id",
    "chain_id",
    "kind",
    "state",
    "title",
    "amount",
    "asset",
    "recipient",
    "recipient_name",
    "tx_hash",
    "reason",
    "created_at",
    "account",
)


def _connect() -> sqlite3.Connection:
    conn = connect(_SCHEMA)
    # The account that paid (several wallets can be used on one page): added to older databases here.
    if "account" not in {row[1] for row in conn.execute("PRAGMA table_info(activity)")}:
        conn.execute("ALTER TABLE activity ADD COLUMN account TEXT NOT NULL DEFAULT ''")
    return conn


def check_entry(raw: Any) -> dict[str, Any]:
    """One activity row as stored. Refuses unknown fields, unknown states and malformed values."""
    if not isinstance(raw, dict):
        # error-message-ok: shape check on the page's own request; the page shows its own message
        raise ContactsError("activity must be an object")
    unknown = set(raw) - set(_FIELDS)
    if unknown:
        # error-message-ok: shape check on the page's own request; the page shows its own message
        raise ContactsError("activity has unknown fields")
    entry: dict[str, Any] = {}
    if not isinstance(raw.get("id"), str) or not _ID.match(raw["id"]):
        # error-message-ok: shape check on the page's own request; the page shows its own message
        raise ContactsError("id must be a proposal id")
    entry["id"] = raw["id"]
    chain_id = raw.get("chain_id")
    if not isinstance(chain_id, int) or isinstance(chain_id, bool) or not 0 < chain_id < 2**53:
        # error-message-ok: shape check on the page's own request; the page shows its own message
        raise ContactsError("chain_id must be a positive integer")
    entry["chain_id"] = chain_id
    if raw.get("kind") not in KINDS:
        # error-message-ok: shape check on the page's own request; the page shows its own message
        raise ContactsError("kind is not a known transaction kind")
    if raw.get("state") not in STATES:
        # error-message-ok: shape check on the page's own request; the page shows its own message
        raise ContactsError("state is not a known proposal state")
    entry["kind"], entry["state"] = raw["kind"], raw["state"]
    for name, limit in _TEXT_LIMITS.items():
        value = raw.get(name, "")
        if not isinstance(value, str) or len(value) > limit or _CONTROL.search(value):
            # error-message-ok: shape check on the page's own request; the page shows its own message
            raise ContactsError(f"{name} must be text of at most {limit} printable characters")
        entry[name] = value
    if not entry["title"] or not entry["created_at"]:
        # error-message-ok: shape check on the page's own request; the page shows its own message
        raise ContactsError("title and created_at are required")
    recipient = raw.get("recipient", "")
    if recipient != "" and (not isinstance(recipient, str) or not _ADDRESS.match(recipient)):
        # error-message-ok: shape check on the page's own request; the page shows its own message
        raise ContactsError("recipient must be an address or empty")
    tx_hash = raw.get("tx_hash", "")
    if tx_hash != "" and (not isinstance(tx_hash, str) or not _TX_HASH.match(tx_hash)):
        # error-message-ok: shape check on the page's own request; the page shows its own message
        raise ContactsError("tx_hash must be a transaction hash or empty")
    account = raw.get("account", "")
    if account != "" and (not isinstance(account, str) or not _ADDRESS.match(account)):
        # error-message-ok: shape check on the page's own request; the page shows its own message
        raise ContactsError("account must be an address or empty")
    entry["recipient"], entry["tx_hash"], entry["account"] = recipient, tx_hash, account
    return entry


def record(network: str, raw: Any) -> None:
    """Adds a proposal's row, or updates it to its latest state (first created_at is kept)."""
    network = network_for(network)
    entry = check_entry(raw)
    with closing(_connect()) as conn, conn:
        conn.execute(
            """INSERT INTO activity (id, network, chain_id, kind, state, title, amount, asset, recipient,
                                     recipient_name, tx_hash, reason, created_at, updated_at, account)
               VALUES (:id, :network, :chain_id, :kind, :state, :title, :amount, :asset, :recipient,
                       :recipient_name, :tx_hash, :reason, :created_at, :updated_at, :account)
               ON CONFLICT(id) DO UPDATE SET
                   state = excluded.state, title = excluded.title, amount = excluded.amount,
                   asset = excluded.asset, recipient = excluded.recipient,
                   recipient_name = excluded.recipient_name, tx_hash = excluded.tx_hash,
                   reason = excluded.reason, updated_at = excluded.updated_at,
                   account = CASE WHEN excluded.account != '' THEN excluded.account ELSE activity.account END
               WHERE activity.network = excluded.network""",
            {**entry, "network": network, "updated_at": int(time.time())},
        )


def recent(network: str, limit: int = 100) -> list[dict[str, Any]]:
    """This network's rows, newest first."""
    network = network_for(network)
    limit = max(1, min(int(limit), MAX_LIST))
    conn = connect_read_only()  # reads never get write access (general_db.connect_read_only)
    if conn is None:
        return []
    with closing(conn):
        try:
            columns = {row[1] for row in conn.execute("PRAGMA table_info(activity)")}
            # A database from before the account column, not written since: its rows have no account.
            selected = ", ".join(f if f in columns else f"'' AS {f}" for f in _FIELDS)
            rows = conn.execute(
                f"SELECT {selected}, updated_at FROM activity WHERE network = ? ORDER BY created_at DESC LIMIT ?",
                (network, limit),
            ).fetchall()
        except sqlite3.OperationalError as error:
            if missing_table(error):
                return []
            raise
    return [dict(zip((*_FIELDS, "updated_at"), row, strict=True)) for row in rows]


def clear(network: str) -> int:
    """Deletes this network's activity (Settings → Clear activity). Returns how many rows went."""
    network = network_for(network)
    with closing(_connect()) as conn, conn:
        return conn.execute("DELETE FROM activity WHERE network = ?", (network,)).rowcount
