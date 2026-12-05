"""Starting and stopping child processes (the system under test, lane workers), the same on every OS.

Every child starts as the leader of its own process group (POSIX: a new session; Windows: a new process
group), so stopping it takes everything it started (a dev server's workers, a browser) but never this process.
Stopping is two steps where the OS allows a polite one: POSIX SIGTERM to the child's group, which a lane turns
into its normal cleanup, then, after a grace period, a forced kill of the whole tree. Windows gets no console
signal: CTRL_BREAK sent to a process that is not a group leader (or one that just exited) reaches every process
on the console, this one and its terminal included. There the harness's own processes are asked through a stop
file instead (framework/suite.py), and anything else is killed as a tree.
"""

from __future__ import annotations

import os
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path
from typing import IO


def executable(cmd: list[str]) -> list[str]:
    """On Windows `pnpm`/`uv` may be `*.cmd`/`*.exe` shims, which Popen does not find by bare name."""
    if sys.platform == "win32":
        found = shutil.which(cmd[0])
        if found:
            return [found, *cmd[1:]]
    return list(cmd)


def spawn_options() -> dict:
    if sys.platform == "win32":
        return {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
    return {"start_new_session": True}


def spawn(cmd: list[str], cwd: Path, env: dict[str, str], log: IO[str], contain: bool = True) -> subprocess.Popen:
    """Start a child in its own process group. `contain` (Windows): put it in this process's kill-on-close job,
    so it dies with this process however this process ends, even killed outright. The page server starts suites
    uncontained: a suite keeps running when the page is closed."""
    process = subprocess.Popen(executable(cmd), cwd=cwd, env=env, stdout=log, stderr=subprocess.STDOUT,
                               stdin=subprocess.DEVNULL, **spawn_options())
    if contain:
        contain_in_job(process)
    return process


_JOB: int | None = None


def _job() -> int | None:
    """This process's Windows job object, created on first use, that kills every process in it when the last
    handle to it closes: when this process exits, however it exits."""
    global _JOB
    if _JOB is not None:
        return _JOB or None
    _JOB = 0
    if sys.platform != "win32":
        return None
    import ctypes
    from ctypes import wintypes

    class Basic(ctypes.Structure):
        _fields_ = [("PerProcessUserTimeLimit", ctypes.c_longlong), ("PerJobUserTimeLimit", ctypes.c_longlong),
                    ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                    ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                    ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD), ("SchedulingClass", wintypes.DWORD)]

    class Counters(ctypes.Structure):
        _fields_ = [(name, ctypes.c_ulonglong) for name in ("ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                                                             "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

    class Extended(ctypes.Structure):
        _fields_ = [("BasicLimitInformation", Basic), ("IoInfo", Counters), ("ProcessMemoryLimit", ctypes.c_size_t),
                    ("JobMemoryLimit", ctypes.c_size_t), ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateJobObjectW.restype = wintypes.HANDLE
    kernel32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    job = kernel32.CreateJobObjectW(None, None)
    if not job:
        return None
    info = Extended()
    info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if kernel32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):  # 9: extended limits
        _JOB = int(job)
    return _JOB or None


def contain_in_job(process: subprocess.Popen) -> bool:
    """Windows: tie the child (and what it starts later) to this process's lifetime. No-op elsewhere: there a
    lane's stop handler stops its children, and a forced stop reads their pids (see framework/suite.py)."""
    job = _job()
    if job is None:
        return False
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    return bool(kernel32.AssignProcessToJobObject(job, int(process._handle)))  # type: ignore[attr-defined]


def request_stop(pid: int, group: bool = True) -> bool:
    """Ask a process (and, when it leads one, its group) to stop and clean up: POSIX SIGTERM. False when it can't
    be asked: always on Windows (see the module notes), where the caller forces instead."""
    if sys.platform == "win32":
        return False
    try:
        if group:
            os.killpg(pid, signal.SIGTERM)
        else:
            os.kill(pid, signal.SIGTERM)
        return True
    except (OSError, ValueError):
        return False


def kill_tree(pid: int, group: bool = True) -> None:
    """Force: the process and everything under it."""
    if sys.platform == "win32":
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True, check=False)
        return
    try:
        if group:
            os.killpg(pid, signal.SIGKILL)
        else:
            os.kill(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def alive(pid: int) -> bool:
    if sys.platform == "win32":
        out = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/NH"], capture_output=True, text=True, check=False).stdout
        return str(pid) in out
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def stop(process: subprocess.Popen, grace_s: float = 5) -> None:
    """Stop the process and its whole tree: ask first, force after `grace_s`, even when the leader already exited
    (its group may still hold children)."""
    if process.poll() is None and request_stop(process.pid):
        try:
            process.wait(timeout=grace_s)
        except subprocess.TimeoutExpired:
            pass
    kill_tree(process.pid)
    try:
        process.wait(timeout=30)
    except subprocess.TimeoutExpired:
        pass


def stop_all(processes: list[subprocess.Popen], grace_s: float = 5) -> None:
    """Ask every process at once, give them one shared grace period, then force whatever is left."""
    for process in processes:
        if process.poll() is None:
            request_stop(process.pid)
    deadline = time.time() + grace_s
    for process in processes:
        try:
            process.wait(timeout=max(0.0, deadline - time.time()))
        except subprocess.TimeoutExpired:
            pass
    for process in processes:
        try:
            kill_tree(process.pid)
            process.wait(timeout=30)
        except Exception:  # noqa: BLE001 - stopping one must never leave the others running
            pass
