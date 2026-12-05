"""A suite's life, the same for every family.

  create_suite      a new suite folder with a unique id (time, family and a random suffix: two starts in the
                    same second never collide) and its suite.json
  SuiteLock         one suite at a time on this machine, whoever starts it (the CLI or the page): an OS file
                    lock, so it is released however the runner ends, even killed. Every suite gives lane N the
                    same ports and the same wallet, so two at once would break each other.
  suite_running     the runner's frame: hold the lock, turn a stop signal into a clean stop, record the status
  run_lanes         one process per lane, at most `parallel` at once, each recorded with its exit code
  lane_running      a lane's frame: turn a stop signal into its normal cleanup, record how the lane ended
  stop_suite        stop a running suite, whether this process started it or not

Stopping politely works the same on every OS: a STOP file in the suite's (or lane's) folder, which the runner
(or lane) watches and turns into its normal cleanup, as Ctrl+C would. POSIX also gets SIGTERM. Windows gets no
console signal at all (core/process.py says why); whatever does not stop within the grace period is killed as
a tree.

Statuses in suite.json: created -> running -> done | error | stopped. A lane's own status (lanes/<label>/
status.json): running -> done | error | stopped, with the error, so a lane that crashed at start-up reads as
crashed and never as a finished lane with bad evidence.
"""

from __future__ import annotations

import _thread
import json
import os
import secrets
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from redteam.core import paths
from redteam.core.events import Events
from redteam.core.process import alive, kill_tree, request_stop, spawn
from redteam.core.records import read_text_retry, write_text_atomic

LOCK_FILE = ".running.lock"
HOLDER_FILE = ".running.json"
LANE_STATUS = "status.json"
LANE_CHILDREN = "children.json"
STOP_FILE = "STOP"  # written to ask a runner or a lane to stop (see the module notes)
LIVE = ("created", "starting", "running")  # "starting": what suites before the lock recorded while setting up
STOP_GRACE_S = 60.0  # how long a stopped lane gets to stop its system and close its doors


class SuiteBusy(RuntimeError):
    def __init__(self, holder: dict | None):
        self.holder = holder or {}
        who = f"suite {self.holder.get('suite')} (pid {self.holder.get('pid')})" if self.holder else "another suite"
        super().__init__(f"{who} is still running: stop it first (the page's Stop, or Ctrl+C where it runs). "
                         "Only one suite can run at a time: every suite gives lane N the same ports and wallet.")


class Stopped(BaseException):
    """Raised in the main thread when the process is asked to stop. A BaseException, so the `except Exception`
    blocks that keep one failure from hiding the rest do not swallow it."""


# ---- suite.json ------------------------------------------------------------------------------------


def suites_root() -> Path:
    return paths.SUITES


def create_suite(family: str, meta: dict, root: Path | None = None) -> Path:
    root = root or suites_root()
    root.mkdir(parents=True, exist_ok=True)
    for _ in range(20):
        suite_id = f"{time.strftime('%Y%m%d-%H%M%S')}-{family}-{secrets.token_hex(2)}"
        path = root / suite_id
        try:
            path.mkdir()
            break
        except FileExistsError:
            continue
    else:
        raise RuntimeError("could not find a free suite id")
    write_text_atomic(path / "suite.json", json.dumps({"id": suite_id, "family": family, "created": time.time(),
                                                       "status": "created", **meta}, indent=2))
    return path


def read_suite(path: Path) -> dict:
    return json.loads(read_text_retry(path / "suite.json"))


_suite_lock = threading.Lock()


def update_suite(path: Path, **changes: Any) -> dict:
    """Change suite.json in place, atomically (the page server reads it while the suite runs)."""
    with _suite_lock:
        meta = read_suite(path)
        meta.update(changes)
        write_text_atomic(path / "suite.json", json.dumps(meta, indent=2))
        return meta


def update_lane(path: Path, label: str, **changes: Any) -> None:
    with _suite_lock:
        meta = read_suite(path)
        lanes = meta.setdefault("lanes", {})
        lanes[label] = {**lanes.get(label, {}), **changes}
        write_text_atomic(path / "suite.json", json.dumps(meta, indent=2))


# ---- one suite at a time -----------------------------------------------------------------------------


def _try_lock(handle) -> bool:
    try:
        if sys.platform == "win32":
            import msvcrt

            # Lock one byte far past the content, so readers of the file are never blocked.
            handle.seek(1 << 20)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except OSError:
        return False


def _unlock(handle) -> None:
    try:
        if sys.platform == "win32":
            import msvcrt

            handle.seek(1 << 20)
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
    except OSError:
        pass


# holder() takes the lock for an instant to see whether anyone holds it, and the page asks it often (start_suite waits
# on it every 0.2 s, the page polls /api/running). So one failed try may be such a probe, not a suite: try again for
# this long before answering "busy".
LOCK_WAIT_S = 2.0
PROBE_WAIT_S = 1.0


class SuiteLock:
    def __init__(self, root: Path | None = None):
        self.root = root or suites_root()
        self._handle = None

    def acquire(self, suite_id: str, wait_s: float = LOCK_WAIT_S) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        handle = (self.root / LOCK_FILE).open("a+b")
        deadline = time.monotonic() + wait_s
        while not _try_lock(handle):
            if time.monotonic() >= deadline:
                handle.close()
                raise SuiteBusy(holder(self.root))
            time.sleep(0.05)
        self._handle = handle
        write_text_atomic(self.root / HOLDER_FILE, json.dumps({"suite": suite_id, "pid": os.getpid(), "since": time.time()}))

    def release(self) -> None:
        if self._handle is None:
            return
        try:
            (self.root / HOLDER_FILE).unlink(missing_ok=True)
        except OSError:
            pass
        _unlock(self._handle)
        self._handle.close()
        self._handle = None


def holder(root: Path | None = None) -> dict | None:
    """Who runs a suite right now ({suite, pid, since}), or None. Asks the OS lock, so a runner that died, however
    it died, never counts as running."""
    root = root or suites_root()
    if not (root / LOCK_FILE).exists():
        return None
    deadline = time.monotonic() + PROBE_WAIT_S
    while True:
        with (root / LOCK_FILE).open("a+b") as handle:
            if _try_lock(handle):
                _unlock(handle)
                return None
        try:
            return json.loads(read_text_retry(root / HOLDER_FILE))
        except FileNotFoundError:
            # Held, but no holder named: another probe holds it for an instant, or a runner has just taken it and
            # is about to write the file. Ask again; only a lock still held with nobody named counts as unknown.
            if time.monotonic() >= deadline:
                return {"suite": None, "pid": None}
            time.sleep(0.05)
        except (OSError, ValueError):
            return {"suite": None, "pid": None}


# ---- stop signals ------------------------------------------------------------------------------------


def install_stop_handlers(stop_file: Path | None = None) -> None:
    """Turn SIGTERM / SIGINT / SIGBREAK, or `stop_file` appearing, into Stopped in the main thread, once: a second
    request while cleaning up is ignored, so the cleanup itself is never cut short. A stale stop file from an
    earlier run is removed first."""
    if threading.current_thread() is not threading.main_thread():
        return
    state = {"stopping": False}

    def handler(signum, _frame):
        if state["stopping"]:
            return
        state["stopping"] = True
        raise Stopped(signal.Signals(signum).name)

    for name in ("SIGTERM", "SIGINT", "SIGBREAK", "SIGHUP"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), handler)
    if stop_file is None:
        return
    stop_file.unlink(missing_ok=True)

    def watch() -> None:
        while not stop_file.exists():
            time.sleep(0.5)
        if not state["stopping"]:
            _thread.interrupt_main(signal.SIGINT)  # the main thread raises Stopped at its next step

    threading.Thread(target=watch, name="stop-file", daemon=True).start()


def ask_to_stop(folder: Path, pid: int | None = None, group: bool = True) -> None:
    """Ask the runner or lane working in `folder` to stop: its stop file, and SIGTERM where the OS has one."""
    try:
        (folder / STOP_FILE).write_text(str(time.time()), encoding="utf-8")
    except OSError:
        pass
    if pid is not None:
        request_stop(pid, group=group)


# ---- the runner ----------------------------------------------------------------------------------------


@contextmanager
def suite_running(path: Path, events: Events) -> Iterator[None]:
    """The suite runner's frame. Refuses to start while another suite runs (SuiteBusy, status error)."""
    meta = read_suite(path)
    lock = SuiteLock(path.parent)
    try:
        lock.acquire(meta["id"])
    except SuiteBusy as busy:
        events.emit("error", "error", str(busy))
        update_suite(path, status="error", error=str(busy), finished=time.time())
        raise
    install_stop_handlers(path / STOP_FILE)
    update_suite(path, status="running", started=time.time(), runner_pid=os.getpid())
    try:
        yield
    except Stopped as stop:
        events.emit("done", "stopped", f"the suite was stopped ({stop})")
        update_suite(path, status="stopped", finished=time.time())
        raise SystemExit(130) from None
    except BaseException as error:
        events.emit("error", "error", f"{type(error).__name__}: {error}")
        update_suite(path, status="error", error=f"{type(error).__name__}: {error}", finished=time.time())
        raise
    else:
        lanes = read_suite(path).get("lanes") or {}
        failed = sorted(label for label, lane in lanes.items() if lane.get("status") != "done")
        update_suite(path, status="done", finished=time.time(), lanes_failed=failed)
        events.emit("done", "done", "every lane finished" if not failed else f"finished; {len(failed)} lane(s) failed: {', '.join(failed)}",
                    failed=failed)
    finally:
        lock.release()


def _lane_dir(path: Path, label: str) -> Path:
    return path / "lanes" / label


def _force_lane(path: Path, label: str, process: subprocess.Popen) -> None:
    """Kill a lane that did not stop in time, and the system processes it had started (their pids are in the
    lane's children.json: on POSIX they lead their own groups, so killing the lane alone would orphan them)."""
    kill_tree(process.pid)
    children = _lane_dir(path, label) / LANE_CHILDREN
    if children.exists():
        try:
            for pid in json.loads(children.read_text(encoding="utf-8")):
                kill_tree(int(pid))
        except (OSError, ValueError):
            pass


def run_lanes(path: Path, labels: list[str], parallel: int, argv: list[str], stagger_s: float = 2.0) -> dict[str, int]:
    """Run one `python -m redteam <argv> <suite> <label>` per lane, at most `parallel` at once, each logging to
    lanes/<label>/lane.log, and wait for all. Each lane's exit code and status go into suite.json. On Stopped,
    every running lane is asked to stop, given STOP_GRACE_S to clean up, then forced; Stopped is re-raised."""
    pending = list(labels)
    running: dict[str, subprocess.Popen] = {}
    codes: dict[str, int] = {}
    last_start = 0.0
    try:
        while pending or running:
            if pending and len(running) < max(1, parallel) and time.time() - last_start >= stagger_s:
                label = pending.pop(0)
                lane_dir = _lane_dir(path, label)
                lane_dir.mkdir(parents=True, exist_ok=True)
                with (lane_dir / "lane.log").open("w", encoding="utf-8") as log:
                    process = spawn([sys.executable, "-m", "redteam", *argv, str(path), label], paths.ROOT,
                                    {**os.environ, "PYTHONUTF8": "1"}, log)
                running[label] = process
                last_start = time.time()
                update_lane(path, label, status="running", pid=process.pid, started=last_start)
            for label, process in list(running.items()):
                code = process.poll()
                if code is None:
                    continue
                del running[label]
                codes[label] = code
                own = lane_status(_lane_dir(path, label))
                status = own.get("status") if own.get("status") in ("done", "error", "stopped") else ("done" if code == 0 else "error")
                if code != 0 and status == "done":
                    status = "error"
                update_lane(path, label, status=status, exit=code, finished=time.time(),
                            **({"error": own.get("error") or f"the lane exited with code {code}"} if status != "done" else {}))
            time.sleep(0.5)
    except Stopped:
        for label, process in running.items():
            ask_to_stop(_lane_dir(path, label), process.pid)
        deadline = time.time() + STOP_GRACE_S
        for label, process in running.items():
            try:
                process.wait(timeout=max(0.0, deadline - time.time()))
            except subprocess.TimeoutExpired:
                _force_lane(path, label, process)
            update_lane(path, label, status="stopped", exit=process.poll(), finished=time.time())
        for label in pending:
            update_lane(path, label, status="stopped", error="the suite was stopped before this lane started")
        raise
    return codes


# ---- one lane --------------------------------------------------------------------------------------


def lane_status(lane_dir: Path) -> dict:
    path = lane_dir / LANE_STATUS
    if not path.exists():
        return {}
    try:
        return json.loads(read_text_retry(path))
    except (OSError, ValueError):
        return {}


def record_children(lane_dir: Path, pids: list[int]) -> None:
    """The system processes a lane started, for a forced stop to find (see _force_lane)."""
    write_text_atomic(lane_dir / LANE_CHILDREN, json.dumps(pids))


@contextmanager
def lane_running(lane_dir: Path, events: Events) -> Iterator[None]:
    """A lane's frame: a stop signal runs the lane's normal cleanup (its finally blocks stop the system and the
    doors), and how the lane ended is written to status.json, the error included."""
    install_stop_handlers(lane_dir / STOP_FILE)
    write_text_atomic(lane_dir / LANE_STATUS, json.dumps({"status": "running", "pid": os.getpid(), "t": time.time()}))
    try:
        yield
    except Stopped as stop:
        events.emit("done", "stopped", f"the lane was stopped ({stop})")
        write_text_atomic(lane_dir / LANE_STATUS, json.dumps({"status": "stopped", "t": time.time()}))
        raise SystemExit(130) from None
    except BaseException as error:
        message = f"{type(error).__name__}: {error}"
        if not isinstance(error, SystemExit):
            events.emit("error", "error", message)
        write_text_atomic(lane_dir / LANE_STATUS, json.dumps({"status": "error", "error": message, "t": time.time()}))
        raise
    else:
        write_text_atomic(lane_dir / LANE_STATUS, json.dumps({"status": "done", "t": time.time()}))


def lane_never_ran(lane_dir: Path) -> str | None:
    """Why a lane has no evidence to judge, when it crashed or was stopped before its system ran; else None."""
    own = lane_status(lane_dir)
    if own.get("status") in ("error", "stopped") and not (lane_dir / "observations.jsonl").exists():
        return own.get("error") or f"the lane was {own['status']} before it observed anything"
    return None


# ---- stopping a suite --------------------------------------------------------------------------------


def stop_suite(suite_path: Path, process: subprocess.Popen | None = None, grace_s: float = STOP_GRACE_S + 30) -> bool:
    """Stop a running suite, whether this process started it (`process`) or not (found by the lock's holder).
    Ask the runner to stop (it stops its lanes, which stop their systems), wait, then force the runner and every
    lane recorded in suite.json. False when nothing was running."""
    meta = read_suite(suite_path)
    current = holder(suite_path.parent)
    pid = process.pid if process is not None and process.poll() is None else None
    if pid is None and current and current.get("suite") == meta["id"] and current.get("pid"):
        pid = int(current["pid"])
    if pid is None:
        return False
    leader = process is not None  # a runner the page started leads its own process group
    ask_to_stop(suite_path, pid, group=leader)

    def gone() -> bool:
        return process.poll() is not None if process is not None else not alive(pid)

    deadline = time.time() + grace_s
    while time.time() < deadline and not gone():
        time.sleep(0.5)
    if not gone():
        kill_tree(pid, group=process is not None)
        for label, lane in (read_suite(suite_path).get("lanes") or {}).items():
            if lane.get("pid") and lane.get("status") == "running":
                kill_tree(int(lane["pid"]))
                children = _lane_dir(suite_path, label) / LANE_CHILDREN
                if children.exists():
                    for child in json.loads(children.read_text(encoding="utf-8")):
                        kill_tree(int(child))
    if read_suite(suite_path).get("status") in LIVE:
        update_suite(suite_path, status="stopped", finished=time.time())
    return True


def settle_status(suite_path: Path) -> dict:
    """suite.json, with a live status corrected when its runner is gone (crashed, killed, or a machine restart):
    written back, so the page never has to guess."""
    meta = read_suite(suite_path)
    if meta.get("status") not in LIVE:
        return meta
    current = holder(suite_path.parent)
    if current and current.get("suite") == meta.get("id"):
        return meta
    if meta.get("status") == "created" and time.time() - float(meta.get("created", 0)) < 30:
        return meta  # just created: its runner may not hold the lock yet
    return update_suite(suite_path, status="stopped", error=meta.get("error") or "its runner ended without finishing",
                        finished=meta.get("finished") or time.time())
