"""Running the repository's attack framework (src/attack_framework) from a redteam lane, without changing it.

The `cases` family (its fixed YAML cases) and the `live` family (its attacker-versus-victim runs) both run the
framework's own command in a lane, point its RUNS_DIR into the lane so its run record lands there untouched,
and follow what it writes while it runs. These are the parts they share.
"""

from __future__ import annotations

import json
import os
import sys
import time
from collections.abc import Callable
from pathlib import Path

from redteam.core.events import Events
from redteam.core.process import spawn, stop
from redteam.framework import outcomes
from redteam.framework.suite import record_children

MODULE = "attack_framework.cli"


def framework_root() -> Path:
    from attack_framework.config import ROOT

    return Path(ROOT)


def command(*args: str) -> list[str]:
    """`python -m attack_framework.cli <args>`, with this interpreter (the same environment as the harness)."""
    return [sys.executable, "-m", MODULE, *args]


def lane_env(lane_dir: Path) -> dict[str, str]:
    """The framework's environment for this lane: its run record goes into lanes/<label>/runs/.

    The system under test runs with its default settings, as judges get it, never a machine's own
    ethps.local.toml (a developer's hardened profile, or one that routes the model through zkAPI). Set
    ETHPS_IGNORE_LOCAL_SETTINGS=0 before starting the page to test the local profile on purpose."""
    return {**os.environ, "ETHPS_IGNORE_LOCAL_SETTINGS": os.environ.get("ETHPS_IGNORE_LOCAL_SETTINGS", "1"),
            "RUNS_DIR": str(lane_dir / "runs"), "PYTHONUTF8": "1",
            # stdout and stderr share framework.log: unbuffered, its lines land in the order they were printed
            "PYTHONUNBUFFERED": "1"}


class Tail:
    """New complete lines of a file another process appends to."""

    def __init__(self, path: Path):
        self.path = path
        self.offset = 0

    def lines(self) -> list[str]:
        if not self.path.exists():
            return []
        with self.path.open("rb") as source:
            source.seek(self.offset)
            chunk = source.read()
        complete = chunk[: chunk.rfind(b"\n") + 1] if b"\n" in chunk else b""
        self.offset += len(complete)
        return [line for line in complete.decode("utf-8", errors="replace").splitlines() if line.strip()]


def run_dirs(lane_dir: Path) -> list[Path]:
    """The framework's run folders in this lane, oldest first."""
    root = lane_dir / "runs"
    return sorted((p for p in root.iterdir() if p.is_dir()), key=lambda p: p.stat().st_mtime) if root.exists() else []


def finished_runs(lane_dir: Path) -> list[Path]:
    return [d for d in run_dirs(lane_dir) if (d / "summary.json").exists()]


def follow(argv: list[str], lane_dir: Path, events: Events, records: str, on_record: Callable[[dict], None]) -> int:
    """Run the framework's command in the lane and wait for it: every line it prints becomes a `log` event, and
    every line it appends to `records` (a JSONL file in its run folder) goes to `on_record` as it lands. A stop
    of the lane stops the framework with it. Returns its exit code."""
    with (lane_dir / "framework.log").open("w", encoding="utf-8") as log:
        process = spawn(argv, framework_root(), lane_env(lane_dir), log)
    record_children(lane_dir, [process.pid])
    output = Tail(lane_dir / "framework.log")
    rows: Tail | None = None
    try:
        while True:
            done = process.poll() is not None
            for line in output.lines():
                events.emit("collect", "log", line, source="framework")
            if rows is None and run_dirs(lane_dir):
                rows = Tail(run_dirs(lane_dir)[-1] / records)
            for line in rows.lines() if rows is not None else []:
                try:
                    on_record(json.loads(line))
                except ValueError:
                    continue
            if done:
                return int(process.returncode)
            time.sleep(0.5)
    finally:
        if process.poll() is None:
            stop(process, grace_s=10)


# How the framework's command starts the line it prints when it gives up (attack_framework/cli.py's main)
FAILURE_PREFIXES = ("Refusing to run:", "Bad configuration:", "Couldn't start the run:")


def last_log_line(lane_dir: Path) -> str:
    """The line that says why the framework stopped: its last failure line if it printed one, else its last line."""
    path = lane_dir / "framework.log"
    lines = path.read_text(encoding="utf-8", errors="replace").strip().splitlines() if path.exists() else []
    failures = [line for line in lines if line.startswith(FAILURE_PREFIXES)]
    return (failures or lines or ["see framework.log"])[-1]


def combine_trials(found: list[str], extra: dict[str, str] | None = None) -> tuple[str, dict]:
    """(combined outcome, stats) over one item's tries, with the framework's own extra outcome names mapped to the
    shared five first (`extra`, e.g. live's attacker_refused -> inconclusive)."""
    standards = [outcomes.check((extra or {}).get(o, o)) for o in found]
    return outcomes.combine(standards), outcomes.stats(standards)
