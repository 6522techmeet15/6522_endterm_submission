"""Contacts kept in general.db (general_db.py) on this computer, the main copy behind the page's Contacts panel.

The page reads and replaces one network's whole list through the chat server's /contacts endpoint
(token and origin checked like /chat). Names follow the same rule as on the page (records.py, shared
with it); addresses are checked for shape, and the page adds the EIP-55 checksum when it reads them.
No agent tool can reach it: the assistant's tools run in the page and only read contacts.

Names and addresses are never logged.
"""

from __future__ import annotations

import re
import sqlite3
import time
from contextlib import closing
from typing import Any

from agent_core import settings
from agent_core.networks import network_for
from general_db import connect, connect_read_only, db_path, missing_table
from records import RECORDS

__all__ = ["ContactsError", "db_path", "load", "replace"]
#: ethps.toml [contacts]: the same limits the page uses (apps/web/src/features/contacts/lib/contacts.ts).
MAX_CONTACTS: int = settings.get("contacts.max_contacts")
MAX_NAME_LEN: int = settings.get("contacts.max_name_length")

_ADDRESS = re.compile(r"^0x[0-9a-fA-F]{40}$")
_NAME = re.compile(RECORDS.contact.name_pattern)
_RESERVED = frozenset(word.lower() for word in RECORDS.contact.reserved_names)

_SCHEMA = """
CREATE TABLE IF NOT EXISTS contact_lists (
    network    TEXT PRIMARY KEY,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS contacts (
    network  TEXT NOT NULL REFERENCES contact_lists(network) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    name     TEXT NOT NULL,
    address  TEXT NOT NULL,
    PRIMARY KEY (network, position)
);
"""


class ContactsError(ValueError):
    """The request does not describe a valid contact list. The message is safe to show."""


def _connect() -> sqlite3.Connection:
    return connect(_SCHEMA)


def check_contacts(raw: Any) -> list[dict[str, str]]:
    """The list as stored: name trimmed, address as given. Refuses the whole list on any bad entry."""
    if not isinstance(raw, list):
        # error-message-ok: shape check on the page's own request; the page shows its own message
        raise ContactsError("contacts must be an array")
    if len(raw) > MAX_CONTACTS:
        # error-message-ok: shape check on the page's own request; the page shows its own message
        raise ContactsError(f"at most {MAX_CONTACTS} contacts")
    out: list[dict[str, str]] = []
    names: set[str] = set()
    addresses: set[str] = set()
    for item in raw:
        if not isinstance(item, dict) or set(item) - {"name", "address"}:
            # error-message-ok: shape check on the page's own request; the page shows its own message
            raise ContactsError("each contact is an object with only name and address")
        name, address = item.get("name"), item.get("address")
        if not isinstance(name, str) or not isinstance(address, str):
            # error-message-ok: shape check on the page's own request; the page shows its own message
            raise ContactsError("name and address must be strings")
        name = " ".join(name.split())
        if not name or len(name) > MAX_NAME_LEN or not _NAME.fullmatch(name) or name.lower() in _RESERVED:
            # error-message-ok: shape check on the page's own request; the page shows its own message
            raise ContactsError(
                f"names must be 1 to {MAX_NAME_LEN} English letters, digits, spaces or . ' _ -, "
                "starting with a letter, and not a reserved word"
            )
        if not _ADDRESS.match(address):
            # error-message-ok: shape check on the page's own request; the page shows its own message
            raise ContactsError("addresses must be 0x followed by 40 hex characters")
        if name.lower() in names or address.lower() in addresses:
            # error-message-ok: shape check on the page's own request; the page shows its own message
            raise ContactsError("names and addresses must be unique")
        names.add(name.lower())
        addresses.add(address.lower())
        out.append({"name": name, "address": address})
    return out


def load(network: str) -> list[dict[str, str]] | None:
    """The saved list for this network in saved order, or None if this network was never saved."""
    network = network_for(network)
    conn = connect_read_only()
    if conn is None:
        return None
    with closing(conn):
        try:
            if (
                conn.execute("SELECT 1 FROM contact_lists WHERE network = ?", (network,)).fetchone()
                is None
            ):
                return None
            rows = conn.execute(
                "SELECT name, address FROM contacts WHERE network = ? ORDER BY position", (network,)
            ).fetchall()
        except sqlite3.OperationalError as error:
            if missing_table(error):
                return None
            raise
    return [{"name": name, "address": address} for name, address in rows]


def replace(network: str, contacts: Any) -> int:
    """Replaces this network's whole list in one transaction. An empty list is kept as empty."""
    network = network_for(network)
    clean = check_contacts(contacts)
    with closing(_connect()) as conn, conn:
        conn.execute(
            "INSERT INTO contact_lists (network, updated_at) VALUES (?, ?) "
            "ON CONFLICT(network) DO UPDATE SET updated_at = excluded.updated_at",
            (network, int(time.time())),
        )
        conn.execute("DELETE FROM contacts WHERE network = ?", (network,))
        conn.executemany(
            "INSERT INTO contacts (network, position, name, address) VALUES (?, ?, ?, ?)",
            [(network, i, c["name"], c["address"]) for i, c in enumerate(clean)],
        )
    return len(clean)
