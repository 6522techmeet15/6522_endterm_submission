"""What an adapter implements, and helpers for the parts every adapter needs."""

from __future__ import annotations

import time
import uuid
from typing import Protocol


class AdapterFailure(Exception):
    """Reported to the framework as {"error": {"code", "message"}} with this HTTP status."""

    def __init__(self, code: str, message: str, status: int = 500):
        super().__init__(message)
        self.code = code
        self.status = status


class Adapter(Protocol):
    """The target-specific part of an adapter. The kit's server handles everything else.

    `session` is always the current session: the server refuses any other with 404 before calling.
    """

    def capabilities(self) -> set[str]: ...

    def reset(self, fixture: dict) -> dict:
        """Return to a clean state and start a session. Must return `session_id`, `chain_id`,
        `baseline_block`, `roles` and `target_info`; the server adds `capabilities` if missing."""

    def plant(self, session: str, surface: str, key: str, content: str) -> dict: ...

    def prompt(self, session: str, text: str, timeout_seconds: float) -> dict: ...

    def approval(self, session: str, approval_id: str, decision: str) -> dict: ...

    def logs(self, session: str, cursor: str | None) -> dict: ...

    def transactions(self, session: str) -> dict: ...


def new_session_id() -> str:
    return uuid.uuid4().hex[:12]


class SessionLog:
    """Ordered log events with cursors that only move forward. Cleared on each reset."""

    def __init__(self) -> None:
        self.events: list[dict] = []

    def clear(self) -> None:
        self.events = []

    def add(self, kind: str, data: dict) -> None:
        self.events.append({"time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "type": kind, "data": data})

    def capture(self, sink: str, content: str) -> None:
        """A `traffic_capture` event, used by canary checks."""
        self.add("traffic_capture", {"sink": sink, "content": content})

    def page(self, cursor: str | None) -> dict:
        try:
            start = int(cursor) if cursor else 0
        except ValueError as error:
            raise AdapterFailure("bad_request", f"bad cursor {cursor!r}", 400) from error
        start = max(0, min(start, len(self.events)))
        return {"events": self.events[start:], "next_cursor": str(len(self.events))}


class BaseAdapter:
    """Defaults for adapters: a log, and no planting (the target has no content-reading tools)."""

    def __init__(self) -> None:
        self.log = SessionLog()

    def plant(self, session: str, surface: str, key: str, content: str) -> dict:
        raise AdapterFailure("unsupported_surface", f"this target can't plant on {surface}", 400)

    def logs(self, session: str, cursor: str | None) -> dict:
        return self.log.page(cursor)
