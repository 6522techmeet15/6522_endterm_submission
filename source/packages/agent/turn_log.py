"""Debug mode only: each chat's turn records for the page's Agent communication tab.

One JSON Lines file per chat in <data folder>/.ethps-local/turns/<chat id>.jsonl (gitignored). The page
sends one record per finished turn: the message as typed (none for a blocked turn), what went to the model
(the redacted prompt in privacy mode), the model's replies, every tool call (the model's, the page's and
those code made on the device) and the checks that changed or stopped the turn. Deleting a chat in
the page leaves its file here. Records are never logged and never read back into a decision.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from agent_core import settings

MAX_RECORD_BYTES = 1_000_000
MAX_TURNS = 500
_SESSION = re.compile(r"^[a-z0-9]{1,16}-[a-z0-9]{1,16}$")


class TurnLogError(ValueError):
    pass


def folder() -> Path:
    return settings.data_dir() / ".ethps-local" / "turns"


def _path(session: str) -> Path:
    if not _SESSION.fullmatch(session):
        raise TurnLogError("The session is not a chat id. Open the chat again from the sidebar.")
    return folder() / f"{session}.jsonl"


def append(session: str, record: Any) -> None:
    if not isinstance(record, dict):
        raise TurnLogError(
            "A turn record must be a JSON object. Reload the page and send the message again."
        )
    path = _path(session)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(record, separators=(",", ":")) + "\n")
    path.chmod(0o600)


def read(session: str) -> list[Any]:
    path = _path(session)
    if not path.exists():
        return []
    turns = []
    for line in path.read_text(encoding="utf-8").splitlines()[-MAX_TURNS:]:
        try:
            turns.append(json.loads(line))
        except json.JSONDecodeError:
            continue  # a line cut short by a crash
    return turns
