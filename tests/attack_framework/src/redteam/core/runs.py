"""Generic run-directory helpers, shared by every family and the suites.

A run directory holds meta.json plus the JSONL records a lane produces (observations, truth, chain,
and whatever a family writes on top). Nothing here knows which family is running.
"""

from __future__ import annotations

import json
import os
import secrets
import subprocess
import time
from pathlib import Path
from urllib.parse import urlsplit

from redteam.core.chain import ChainReader, load_chains
from redteam.core.lanes import system_base_env, system_dir
from redteam.core.matrix import Config
from redteam.core.observe import Identity, Observer, Recorder, public_ip
from redteam.core.paths import RUNS
from redteam.core.process import executable
from redteam.core.records import read_text_retry, write_jsonl, write_text_atomic
from redteam.core.tor import TorControl, TorControlError


def new_run_dir(config: str) -> Path:
    """A fresh run folder: the time, the configuration and a random suffix, so two runs started in the same
    second never collide."""
    RUNS.mkdir(parents=True, exist_ok=True)
    while True:
        path = RUNS / f"{time.strftime('%Y%m%d-%H%M%S')}-{config}-{secrets.token_hex(2)}"
        try:
            path.mkdir()
            return path
        except FileExistsError:
            continue


def read_meta(run_dir: Path) -> dict:
    return json.loads(read_text_retry(run_dir / "meta.json"))


def write_meta(run_dir: Path, meta: dict) -> None:
    """Written atomically: the page server reads a lane's meta.json while the lane runs."""
    write_text_atomic(run_dir / "meta.json", json.dumps(meta, indent=2, sort_keys=True))


def git_commit(path: Path) -> str | None:
    try:
        out = subprocess.run(["git", "-C", str(path), "rev-parse", "--short", "HEAD"], capture_output=True, text=True, timeout=10)
        return out.stdout.strip() or None
    except (OSError, subprocess.TimeoutExpired):
        return None


def start_observer(config: Config, run_dir: Path, signer=None, tor_control: bool = True, ip: str | None = None) -> tuple[Observer, dict]:
    recorder = Recorder(run_dir / "observations.jsonl", run_dir.name, config.name)
    doors = config.doors(signer)
    control = None
    port = int(config.defaults.get("tor_control_port") or 0)
    if tor_control and port and any((d.seen or d.route).kind == "tor" for d in doors):
        try:
            control = TorControl(port=port, password=os.environ.get("TOR_CONTROL_PASSWORD"))
        except (OSError, TorControlError):
            control = None
    identity = Identity(ip or public_ip(), control, config.defaults["tor_socks"])
    described = [{"vantage": d.vantage, "observer": d.observer, "port": d.port, "upstream": urlsplit(d.upstream).netloc,
                  "forwards_by": d.route.kind, "party_sees": (d.seen or d.route).kind} for d in doors]
    observer = Observer(doors, recorder, identity)
    observer.start()
    return observer, {"doors": described, "user_ip": identity.public_ip, "tor_control": control is not None}


def pull_chain(run_dir: Path, proxy: str | None = None, pad_s: float = 120) -> int:
    meta = read_meta(run_dir)
    chain = load_chains()[meta["chain"]]
    reader = ChainReader(chain, proxy=proxy)
    t0 = float(meta["t0"]) - pad_s
    t1 = min(float(meta["t1"]) + float(meta["window_s"]), time.time())
    txs = reader.window(t0, t1, tokens=[t.address for t in chain.tokens.values()])
    return write_jsonl(run_dir / "chain.jsonl", txs)


def system_command(target: dict, key: str, env: dict[str, str]) -> None:
    subprocess.run(executable(list(target[key])), cwd=system_dir(target), env={**system_base_env(), **env}, check=True, timeout=600)
