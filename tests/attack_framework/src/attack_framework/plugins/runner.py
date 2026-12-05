"""Runs one plugin against a target. Never raises, never changes a run's results."""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Literal

import httpx

from ..chain import is_loopback_url
from .spec import PluginSpec, check, resolve_executable

TAIL = 1500


@dataclass
class PluginRun:
    name: str
    status: Literal["ok", "skipped", "error", "timeout"]
    reason: str = ""
    artefacts: list[str] = field(default_factory=list)
    out_dir: str = ""
    duration_s: float = 0.0

    def public(self) -> dict:
        return asdict(self)


def fill(value: str, spec: PluginSpec, target_url: str, out_dir: Path) -> str:
    return (
        value.replace("${target_url}", target_url)
        .replace("${out_dir}", str(out_dir))
        .replace("${plugin_dir}", str(spec.folder))
        .replace("${python}", sys.executable)
    )


def _command(spec: PluginSpec, raw: list[str], target_url: str, out_dir: Path) -> list[str]:
    first = resolve_executable(spec, raw[0]) or raw[0]
    return [first] + [fill(arg, spec, target_url, out_dir) for arg in raw[1:]]


def _tail(text: str) -> str:
    return (text or "").strip()[-TAIL:] or "(no output)"


def run_command(spec: PluginSpec, raw: list[str], target_url: str, out_dir: Path) -> tuple[str, str, str]:
    """Run a plugin command in its own folder and process group. Returns (status, reason, stdout)."""
    env = {**os.environ, **{k: fill(v, spec, target_url, out_dir) for k, v in spec.env.items()}}
    process = subprocess.Popen(
        _command(spec, raw, target_url, out_dir), cwd=spec.folder, env=env, text=True,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL, start_new_session=True,
    )
    try:
        stdout, stderr = process.communicate(timeout=spec.timeout_s)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.communicate()
        return "timeout", f"didn't finish in {spec.timeout_s:g}s", ""
    if process.returncode != 0:
        return "error", f"exit {process.returncode}: {_tail(stderr or stdout)}", stdout
    return "ok", "", stdout


def run_plugin(spec: PluginSpec, target_url: str, out_dir: Path) -> PluginRun:
    started = time.monotonic()
    out_dir = Path(out_dir)
    result = PluginRun(spec.name, "skipped", out_dir=str(out_dir))
    try:
        availability = check(spec)
        if not availability.ok:
            result.reason = availability.reason
        elif not is_loopback_url(target_url):
            result.reason = f"refused: target {target_url} isn't on loopback"
        else:
            out_dir.mkdir(parents=True, exist_ok=True)
            if spec.kind == "subprocess":
                result.status, result.reason, _ = run_command(spec, spec.command, target_url, out_dir)
            else:
                response = httpx.post(
                    spec.url, json={"target_url": target_url, "out_dir": str(out_dir)}, timeout=spec.timeout_s, trust_env=False
                )
                (out_dir / "response.json").write_text(response.text)
                result.status = "ok" if response.is_success else "error"
                result.reason = "" if response.is_success else f"HTTP {response.status_code}: {_tail(response.text)}"
            if result.status == "ok":
                found = {str(p) for pattern in (spec.outputs or ["*"]) for p in out_dir.glob(pattern) if p.is_file()}
                result.artefacts = sorted(found)
    except httpx.TimeoutException:
        result.status, result.reason = "timeout", f"didn't answer in {spec.timeout_s:g}s"
    except Exception as error:  # a plugin must never break a run
        result.status, result.reason = "error", f"{type(error).__name__}: {error}"
    result.duration_s = round(time.monotonic() - started, 3)
    return result


def save_runs(runs: list[PluginRun], path: Path) -> None:
    path.write_text(json.dumps([r.public() for r in runs], indent=2))
