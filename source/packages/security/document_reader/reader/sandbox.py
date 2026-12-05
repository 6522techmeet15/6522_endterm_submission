"""Run the quarantine worker in the strongest available isolation.

Levels, strongest first: ``container`` (docker/podman + local image), ``bwrap``
(Linux bubblewrap), ``subprocess`` (always available). ``READER_ISOLATION`` may
only force a weaker level. Limits are enforced from the host side: wall time,
capped stdout, CPU/memory rlimits on POSIX, container/bwrap restrictions.

A PDF is drawn by pdfium, native code. Without a container or bwrap (e.g. Windows, or macOS
without Docker), the worker runs as a plain ``subprocess``: a separate process with a minimal
environment (no API keys), the wall-time and output caps, and CPU/memory rlimits on POSIX, as the
earlier reader did. That keeps a pdfium crash or hang out of the server, but it is not a sandbox:
the worker can see the user's files and the network. Typed links never run here: they go to the
WebAssembly sandbox (link_job.py).

This module picks the level and runs a job. Starting the worker at each level is in
sandbox_argv.py, running it under the limits in sandbox_exec.py.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import sys
import time
import uuid

from reader import wasm
from reader.web.link_job import WORKER_ERROR_REASON, _run_url_wasm
from reader.models import WorkerResult
from reader.sandbox_argv import (
    IMAGE,
    _bwrap_argv,
    _child_env,
    _cli_env,
    _container_argv,
    _minimal_env,
    _worker_argv,
)
from reader.sandbox_exec import (
    MEMORY_LIMIT_BYTES,
    TIMEOUT_S,
    Level,
    _execute,
    _make_temp_dir,
    _open_for_sandbox,
    _parse,
    _reject,
    _remove,
)

LEVELS: tuple[Level, ...] = ("container", "bwrap", "subprocess")  # strongest first

log = logging.getLogger("reader.sandbox")

PROBE_TIMEOUT_S = 5
# Link checks parse pages in the WebAssembly sandbox: the same limits apply there.
wasm.configure(memory_limit=MEMORY_LIMIT_BYTES, wall_time_s=float(TIMEOUT_S))
INPUT_NAME = "input.pdf"
LEVEL_CACHE_S = 60
SELF_TEST_TIMEOUT_S = 10
SELF_TEST_JOB = b'{"kind": "none"}'  # the worker must answer "unreadable"

URL_WASM_REASON = (
    "Links cannot be checked because the reader's WebAssembly sandbox is not installed. "
    "Save the page as a PDF and upload that instead."
)


# ---- level detection ----------------------------------------------------------


def _quiet_ok(argv: list[str], env: dict[str, str] | None = None) -> bool:
    try:
        proc = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=PROBE_TIMEOUT_S, env=env)
    except (OSError, subprocess.SubprocessError):
        return False
    return proc.returncode == 0


def _container_cli() -> str | None:
    """docker/podman whose daemon answers within 5 s and has the image locally.

    Never pulls or builds images.
    """
    for name in ("docker", "podman"):
        cli = shutil.which(name)
        if cli is None:
            continue
        env = _cli_env()
        if _quiet_ok([cli, "info"], env) and _quiet_ok([cli, "image", "inspect", IMAGE], env):
            return cli
    return None


def _bwrap_available() -> bool:
    if not sys.platform.startswith("linux"):
        return False
    bwrap = shutil.which("bwrap")
    if bwrap is None:
        return False
    # Unprivileged user namespaces may be disabled; check bwrap actually works.
    return _quiet_ok([bwrap, "--unshare-all", "--ro-bind", "/", "/", "--", "true"],
                     _minimal_env())


# READER_ISOLATION value -> (monotonic time, level); probes cost up to seconds.
_level_cache: dict[str, tuple[float, Level]] = {}


def _self_test(level: Level) -> bool:
    """Run the worker under ``level`` with an invalid job; the level works only if it
    answers with exactly one valid RenderResult line, status unreadable, within 10 s."""
    work_dir = _make_temp_dir()
    kill = None
    finished = False
    try:
        os.chmod(work_dir, 0o755)
        if level == "container":
            cli = _container_cli()
            if cli is None:
                return False
            name = f"reader-selftest-{uuid.uuid4().hex}"
            argv, env = _container_argv(cli, name, work_dir), _cli_env()

            def kill() -> None:
                _quiet_ok([cli, "kill", name], env)
        else:
            argv, env = _bwrap_argv(work_dir), _minimal_env()
        status, stdout = _execute(argv, env, SELF_TEST_JOB, work_dir, kill,
                                  rlimits=level != "container", timeout=SELF_TEST_TIMEOUT_S)
        finished = status == "ok"
        if status != "ok":
            log.warning("sandbox: the %s self-test failed (%s)", level, status)
            return False
        if _parse(stdout).status != "unreadable":
            log.warning("sandbox: the %s self-test gave the wrong answer", level)
            return False
        return True
    except Exception as exc:  # noqa: BLE001 - any failure means the level is unusable
        log.warning("sandbox: the %s self-test raised %s", level, type(exc).__name__)
        return False
    finally:
        if kill is not None and not finished:
            kill()
        _remove(work_dir)


def _probe_level(forced: str) -> Level:
    allowed = LEVELS[LEVELS.index(forced):] if forced in LEVELS else LEVELS
    for level in allowed:
        if level == "container" and _container_cli() is not None and _self_test(level):
            return "container"
        if level == "bwrap" and _bwrap_available() and _self_test(level):
            return "bwrap"
    return "subprocess"


def detect_level() -> Level:
    """Strongest level whose self-test passes, cached for 60 s per READER_ISOLATION value."""
    forced = os.environ.get("READER_ISOLATION", "")
    now = time.monotonic()
    cached = _level_cache.get(forced)
    if cached is not None and now - cached[0] < LEVEL_CACHE_S:
        return cached[1]
    level = _probe_level(forced)
    strongest = forced if forced in LEVELS else LEVELS[0]
    if level != strongest and (cached is None or cached[1] != level):
        # Once per change, so a weaker isolation level is never silent (#353).
        log.warning("sandbox: documents are drawn at the %s level; the %s level is not available here", level, strongest)
    _level_cache[forced] = (now, level)
    return level


def run_job(job: dict, data: bytes | None) -> WorkerResult:
    """A typed link (``{"kind": "url", "url": ...}``), always in the WebAssembly sandbox, refused when
    its runtime is missing (issue #13). Never raises; every failure is a REJECT."""
    try:
        if job.get("kind") == "url":
            if wasm.available():
                return _run_url_wasm(job)
            return _reject("isolation", URL_WASM_REASON, "wasm")
    except Exception:  # noqa: BLE001
        return _reject("worker_error", WORKER_ERROR_REASON, "wasm")
    return _reject("worker_error", WORKER_ERROR_REASON, "wasm")


def run_worker(job: dict, data: bytes) -> tuple[Level, str, bytes]:
    """Draw one PDF in the worker at the strongest level: (level, status, stdout). Status ``ok``: the
    worker answered, though its line is still untrusted (reader/documents/render_client.py checks it);
    else ``timeout``, ``oversize`` (too much output) or ``error``. At the ``subprocess`` level the worker
    is a plain child process that reads the temp file by its host path."""
    level = detect_level()
    work_dir = _make_temp_dir()
    kill_container = None
    finished = False
    try:
        host_input = os.path.join(work_dir, INPUT_NAME)
        with open(host_input, "wb") as fh:
            fh.write(data)
        if level != "subprocess":
            _open_for_sandbox(work_dir, host_input)
        # container/bwrap mount the temp dir read-only at /input; a plain process reads it in place.
        path = host_input if level == "subprocess" else f"/input/{INPUT_NAME}"
        worker_job = {**job, "kind": "pdf", "isolation": level, "path": path}
        if level == "container":
            cli = _container_cli()
            if cli is None:
                return level, "error", b""
            name = f"reader-{uuid.uuid4().hex}"
            argv, env = _container_argv(cli, name, work_dir), _cli_env()

            def kill_container() -> None:
                _quiet_ok([cli, "kill", name], env)
        elif level == "bwrap":
            argv, env = _bwrap_argv(work_dir), _minimal_env()
        else:
            argv, env = _worker_argv(), _child_env()
        # rlimits bound the worker (subprocess) and bwrap; the container CLI is limited by
        # --memory/--pids-limit instead.
        status, stdout = _execute(argv, env, json.dumps(worker_job).encode("utf-8"), work_dir, kill_container,
                                  rlimits=level != "container")
        finished = status == "ok"  # the CLI exited 0, so the --rm container is gone
        return level, status, stdout
    except Exception:  # noqa: BLE001 - fail closed, never leak details
        return level, "error", b""
    finally:
        if kill_container is not None and not finished:
            kill_container()  # oversize, error, timeout or exception: never leave it running
        _remove(work_dir)
