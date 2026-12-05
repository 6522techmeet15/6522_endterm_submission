"""Starts a target from its profile, as separate processes. The framework never imports target code."""

from __future__ import annotations

import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import Iterator
from urllib.parse import urlparse

import httpx

from .profile import Command, TargetProfile, load_profile

STDERR_TAIL = 1500


class LaunchError(RuntimeError):
    """A target couldn't be started. The run must stop before any trial."""


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def port_of(wait_for: str) -> int:
    if wait_for.startswith("port:"):
        return int(wait_for[5:])
    parsed = urlparse(wait_for)
    return parsed.port or (443 if parsed.scheme == "https" else 80)


def port_open(port: int) -> bool:
    try:
        socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
        return True
    except OSError:
        return False


def _ready(wait_for: str, headers: dict[str, str] | None = None) -> bool:
    if wait_for.startswith("port:"):
        return port_open(port_of(wait_for))
    try:
        return httpx.get(wait_for, timeout=1.0, trust_env=False, headers=headers or None).status_code < 500
    except httpx.HTTPError:
        return False


def _tail(log: Path) -> str:
    text = log.read_text(errors="replace") if log.exists() else ""
    return text[-STDERR_TAIL:].strip() or "(no output)"


def _stop(process: subprocess.Popen) -> None:
    """Stop the process and everything it started (pnpm starts vite, for example)."""
    if sys.platform == "win32":
        # No process groups to signal on Windows: taskkill /T ends the whole tree, even after the leader exited.
        subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], capture_output=True, check=False)
        process.wait()
        return
    if process.poll() is None:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass
    try:
        os.killpg(process.pid, signal.SIGKILL)  # stragglers in the group, even if the leader exited
    except (ProcessLookupError, PermissionError):
        pass
    process.wait()


def _spawn_options() -> dict:
    """Run each target process apart from ours, so stopping it can't take this process down too."""
    if sys.platform == "win32":
        return {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
    return {"start_new_session": True}


def _executable(cmd: list[str]) -> list[str]:
    """On Windows `pnpm` is `pnpm.cmd`, which Popen won't find by bare name."""
    if sys.platform == "win32":
        found = shutil.which(cmd[0])
        if found:
            return [found, *cmd[1:]]
    return cmd


def _start(command: Command, logs: Path, stack: ExitStack, shared_env: dict[str, str]) -> None:
    label = command.label
    if command.run == "service" and command.wait_for and port_open(port_of(command.wait_for)):
        port = port_of(command.wait_for)
        raise LaunchError(f"{label}: port {port} is already in use, so it can't start there. Stop whatever is listening, or change the profile")
    log = logs / f"{len(list(logs.iterdir()))}-{label}.log"
    handle = log.open("w")
    stack.callback(handle.close)
    try:
        process = subprocess.Popen(
            _executable(command.cmd),
            cwd=command.cwd,
            env={**os.environ, **shared_env, **command.env},
            stdout=handle,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            **_spawn_options(),
        )
    except OSError as error:
        raise LaunchError(f"{label}: couldn't run {command.cmd[0]!r}: {error}") from error
    stack.callback(_stop, process)

    deadline = time.monotonic() + command.timeout_s
    if command.run == "task":
        try:
            code = process.wait(timeout=command.timeout_s)
        except subprocess.TimeoutExpired:
            raise LaunchError(f"{label} didn't finish in {command.timeout_s:g}s: {_tail(log)}")
        if code != 0:
            raise LaunchError(f"{label} failed (exit {code}): {_tail(log)}")
        return
    if not command.wait_for:
        return
    while not _ready(command.wait_for, command.wait_headers):
        if process.poll() is not None:
            raise LaunchError(f"{label} exited early (exit {process.returncode}): {_tail(log)}")
        if time.monotonic() > deadline:
            raise LaunchError(f"{label} didn't become ready at {command.wait_for} in {command.timeout_s:g}s: {_tail(log)}")
        time.sleep(0.05)


@contextmanager
def start_target(profile: TargetProfile) -> Iterator[str]:
    """Start the profile's commands in order, yield the adapter's base URL, then stop them in reverse."""
    with ExitStack() as stack:
        logs = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="af-target-")))
        # Adapters read the profile's vars (selectors, fixture, ...) from here; secrets are left out.
        shared_env = {"AF_TARGET_VARS": json.dumps(profile.public()["vars"])}
        for command in profile.start:
            _start(command, logs, stack, shared_env)
        yield profile.base_url


@contextmanager
def mock_target(mode: str, rpc_url: str, token: str, disabled_surfaces: tuple[str, ...] = ()):
    """Shortcut: run targets/mock.yaml in the given mode, and yield its base URL."""
    surface_args = [arg for surface in disabled_surfaces for arg in ("--disable-surface", surface)]
    overrides = {"mode": mode, "fork_rpc_url": rpc_url, "token": token, "surface_args": surface_args}
    with start_target(load_profile("targets/mock.yaml", overrides)) as url:
        yield url
