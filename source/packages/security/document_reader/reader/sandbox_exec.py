"""Running one quarantine worker process with limits enforced from the host side: wall time, capped
stdout, CPU and memory rlimits on POSIX. Every failure becomes a REJECT.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from typing import Literal

from agent_core import settings

from reader.documents.models import RenderResult
from reader.models import Finding, WorkerResult
from reader.sandbox_argv import MEMORY_LIMIT_MB, _minimal_env

if os.name != "nt":
    import resource
else:  # pragma: no cover - Windows has no rlimits
    resource = None

Level = Literal["container", "bwrap", "subprocess"]

# ethps.toml [document_reader.sandbox]: limits for each document job (bounds in settings-schema.json).
TIMEOUT_S: int = settings.get("document_reader.sandbox.timeout_s")
MAX_OUTPUT_BYTES: int = settings.get("document_reader.sandbox.max_output_mb") * 1024 * 1024
CPU_LIMIT_S: int = settings.get("document_reader.sandbox.cpu_limit_s")
MEMORY_LIMIT_BYTES = MEMORY_LIMIT_MB * 1024 * 1024

TIMEOUT_REASON = "The document took too long to check, so it was not used. Try a smaller or simpler document."


def _reject(id_: str, reason: str, level: Level) -> WorkerResult:
    return WorkerResult(
        verdict="REJECT",
        findings=[Finding(id=id_, severity="reject", page=None, reason=reason)],
        removed={"hiddenItems": 0},
        visible_text={},
        isolation=level,
    )


def _posix_limits() -> None:  # runs in the child on POSIX (called directly in tests)
    resource.setrlimit(resource.RLIMIT_CPU, (CPU_LIMIT_S, CPU_LIMIT_S))
    # macOS refuses RLIMIT_AS (setrlimit raises ValueError), which crashed every worker
    # there. It gets no address-space cap at this level; the input-size, decompression and
    # CPU limits still apply, and web parsing has its own memory cap in the wasm sandbox.
    if sys.platform != "darwin":
        resource.setrlimit(resource.RLIMIT_AS, (MEMORY_LIMIT_BYTES, MEMORY_LIMIT_BYTES))


# ---- running ---------------------------------------------------------------------


def _kill_tree(proc: subprocess.Popen) -> None:
    if os.name == "nt":
        # The venv python.exe on Windows is a launcher with a child interpreter.
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       env=_minimal_env(), check=False)
    else:
        try:
            os.killpg(proc.pid, 9)
        except OSError:
            pass
    try:
        proc.kill()
    except OSError:
        pass


def _execute(argv: list[str], env: dict[str, str], job_bytes: bytes, cwd: str,
             on_abort=None, rlimits: bool = True,
             timeout: float = TIMEOUT_S) -> tuple[str, bytes]:
    """Run ``argv``; return (status, stdout) with status ok|timeout|error|oversize."""
    posix = os.name != "nt"
    proc = subprocess.Popen(
        argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env=env, cwd=cwd,
        preexec_fn=_posix_limits if posix and rlimits else None,
        start_new_session=posix,
    )
    chunks: list[bytes] = []
    oversize = threading.Event()

    def read_stdout() -> None:
        total = 0
        while chunk := proc.stdout.read(65536):
            total += len(chunk)
            if total > MAX_OUTPUT_BYTES:
                oversize.set()
                if on_abort is not None:
                    on_abort()
                _kill_tree(proc)
                return
            chunks.append(chunk)

    reader = threading.Thread(target=read_stdout, daemon=True)
    reader.start()
    try:
        proc.stdin.write(job_bytes)
        proc.stdin.close()
    except OSError:
        pass  # the child exited early; its exit code decides
    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        if on_abort is not None:
            on_abort()
        _kill_tree(proc)
        proc.wait()
        reader.join(timeout=5)
        return "timeout", b""
    reader.join(timeout=5)
    if oversize.is_set():
        return "oversize", b""
    if reader.is_alive() or proc.returncode != 0:
        return "error", b""
    return "ok", b"".join(chunks)


def _parse(stdout: bytes) -> RenderResult:
    """The worker's one line, validated; ``ValueError`` (or a ValidationError) when it is anything else."""
    lines = [line for line in stdout.splitlines() if line.strip()]
    if len(lines) != 1:
        # error-message-ok: internal; the caller turns any failure into a block
        raise ValueError("expected exactly one result line")
    return RenderResult.model_validate_json(lines[0])


def _remove(path: str) -> None:
    for _ in range(10):  # Windows may hold the file briefly after a kill
        try:
            shutil.rmtree(path)
            return
        except FileNotFoundError:
            return
        except OSError:
            time.sleep(0.2)
    shutil.rmtree(path, ignore_errors=True)


def _open_for_sandbox(work_dir: str, input_path: str) -> None:
    """mkdtemp makes a 0700 dir; the container/bwrap user must traverse and read it."""
    os.chmod(work_dir, 0o755)
    os.chmod(input_path, 0o644)


def _make_temp_dir() -> str:
    return tempfile.mkdtemp(prefix="reader-")
