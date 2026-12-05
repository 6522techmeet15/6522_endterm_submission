"""A lane's narration: append-only JSONL the suite page reads while the lane runs.

One object per line: {seq, t, phase, kind, text, data}. Several processes never write one file (each lane
has its own), so a lock per writer is enough.
"""

from __future__ import annotations

import json
import threading
import time
from pathlib import Path
from typing import Any


class Events:
    def __init__(self, path: Path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._seq = sum(1 for _ in path.open(encoding="utf-8")) if path.exists() else 0

    def emit(self, phase: str, kind: str, text: str, /, **data: Any) -> None:
        with self._lock:
            self._seq += 1
            row = {"seq": self._seq, "t": time.time(), "phase": phase, "kind": kind, "text": text, "data": data}
            with self.path.open("a", encoding="utf-8") as out:
                out.write(json.dumps(row, default=str) + "\n")


def read_events(path: Path, since: int = 0, limit: int = 2000) -> list[dict]:
    if not path.exists():
        return []
    out = []
    with path.open(encoding="utf-8") as rows:
        for line in rows:
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue  # a line still being written
            if row.get("seq", 0) > since:
                out.append(row)
                if len(out) >= limit:
                    break
    return out
