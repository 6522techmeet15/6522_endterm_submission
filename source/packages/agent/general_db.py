"""general.db: the one SQLite file on this computer behind the chat server's stored data.

It holds the contacts (contacts_db.py), the transaction activity (activity_db.py), the text of
documents the reader checked (documents_db.py), the chats (chats_db.py) and the page's other saved
values (state_db.py). The file was called contacts.db before it held
more than contacts; an existing contacts.db is renamed to general.db the first time it is opened,
so nothing saved is lost.

Where it lives: general_db.path (GENERAL_DB; CONTACTS_DB is still read), else general.db in the
user data folder (the repository in a clone). Only this computer account may read or write it (_owner_only).
"""

from __future__ import annotations

import os
import sqlite3
from pathlib import Path

from agent_core import settings

DEFAULT_DB_PATH = settings.DATA_DIR / "general.db"
#: The file's name before it held documents. Renamed to DEFAULT_DB_PATH the first time it is opened.
CONTACTS_DB_PATH = settings.DATA_DIR / "contacts.db"
#: Where the file was kept before #143. Moved to DEFAULT_DB_PATH the first time it is opened.
OLD_DB_PATH = Path(__file__).resolve().parent / "data" / "contacts.db"


def db_path() -> Path:
    """general_db.path (GENERAL_DB, or the older CONTACTS_DB), else general.db in the user data folder."""
    return Path(settings.get("general_db.path") or DEFAULT_DB_PATH)


def _move_old_db(path: Path) -> None:
    """Keep the contacts and activity of an older copy by moving its file to general.db."""
    if path != DEFAULT_DB_PATH or path.exists():
        return
    if CONTACTS_DB_PATH.is_file():
        CONTACTS_DB_PATH.replace(path)
    elif OLD_DB_PATH.is_file():
        OLD_DB_PATH.replace(path)
        try:
            OLD_DB_PATH.parent.rmdir()
        except OSError:
            pass  # the old folder holds other files; leave it


def _owner_only(path: Path) -> None:
    """Narrow a file made before general.db was kept to this account (Windows has no such mode bits)."""
    if os.name != "nt" and path.stat().st_mode & 0o077:
        path.chmod(0o600)


def connect(schema: str) -> sqlite3.Connection:
    """A connection to general.db with ``schema`` created if missing. Close it after use."""
    path = db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    _move_old_db(path)
    # Created here, not by SQLite, so it is never readable by others; its journal and WAL files take its mode.
    os.close(os.open(path, os.O_WRONLY | os.O_CREAT, 0o600))
    _owner_only(path)
    conn = sqlite3.connect(path, timeout=5)
    conn.execute("PRAGMA foreign_keys = ON")
    conn.executescript(schema)
    return conn


def connect_read_only() -> sqlite3.Connection | None:
    """A connection that can only read, or None when there is no database yet.

    Least privilege for the read endpoints: SQLite opens the file read-only (mode=ro) and refuses
    every write on the connection (query_only), so a read path cannot change, create or delete
    anything, even through a bug or a crafted request. Only connect() writes.
    """
    path = db_path()
    _move_old_db(path)  # a file move, so an older contacts.db is still found
    if not path.is_file():
        return None
    _owner_only(path)
    conn = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True, timeout=5)
    conn.execute("PRAGMA query_only = ON")
    return conn


def missing_table(error: sqlite3.OperationalError) -> bool:
    """A database file made before a table existed: a read finds nothing there, not an error."""
    return str(error).startswith("no such table")
