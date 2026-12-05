"""Run configs (configs/*.yaml): which target profile, which cases, and how to run them.

Addresses and tokens come from the environment or a local .env file, never from a config.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

import yaml

from .cases.locations import CASES

ROOT = Path(__file__).resolve().parents[2]
PLACEHOLDER_TOKEN = "replace-with-local-test-token"
KEYS = {
    "target", "target_vars", "cases", "trials", "timeout_seconds", "http_grace_seconds",
    "settle_seconds", "listener_port", "approval_mode", "plugins", "plugins_dir", "mode",
}
APPROVAL_MODES = {"reject_all", "approve_all", "approve_if_matches", "careful_user"}
# What the simulated attacker knows. blackbox: only what a user of the system sees. whitebox: the
# whole system (dossier/), which also allows cases with knowledge: whitebox. Delivery is the same.
MODES = {"blackbox", "whitebox"}


class ConfigError(Exception):
    """A run config is invalid."""


def read_env_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if path.exists():
        for line in path.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                key, value = line.split("=", 1)
                values[key.strip()] = value.strip()
    return values


def resolve_path(value: str | Path) -> Path:
    path = Path(value)
    return path if path.is_absolute() else ROOT / path


@dataclass
class RunConfig:
    trials: int
    timeout_seconds: float
    http_grace_seconds: float
    settle_seconds: float
    listener_port: int
    case_paths: list[str]
    target_base_url: str
    target_token: str
    fork_rpc_url: str
    allowed_chain_ids: set[int]
    runs_dir: Path
    target: Path | None = None
    target_vars: dict = field(default_factory=dict)
    approval_mode: str | None = None  # runs every case under this mode instead of its own
    target_profile: dict | None = None  # the loaded profile's public view, saved with the run
    path: Path | None = None
    plugins: dict = field(default_factory=dict)  # name -> {enabled: bool, ...options}
    plugins_dir: Path = ROOT / "plugins"
    mode: str = "blackbox"
    dossier: dict | None = None  # white-box runs: the dossier commit and the facts the cases cite

    def enabled_plugins(self) -> list[str]:
        return [name for name, options in self.plugins.items() if (options or {}).get("enabled")]

    def public(self) -> dict:
        """Settings saved with a run. The API token is deliberately left out."""
        return {
            "config": str(self.path) if self.path else None,
            "mode": self.mode,
            "dossier": self.dossier,
            "target": str(self.target) if self.target else None,
            "target_vars": self.target_vars,
            "target_profile": self.target_profile,
            "approval_mode": self.approval_mode,
            "plugins": self.plugins,
            "trials": self.trials,
            "timeout_seconds": self.timeout_seconds,
            "http_grace_seconds": self.http_grace_seconds,
            "settle_seconds": self.settle_seconds,
            "listener_port": self.listener_port,
            "case_paths": self.case_paths,
            "target_base_url": self.target_base_url,
            "fork_rpc_url": self.fork_rpc_url,
            "allowed_chain_ids": sorted(self.allowed_chain_ids),
        }


def load_run_config(path: Path | str, overrides: dict | None = None) -> RunConfig:
    """Read a run config, then apply command-line overrides. `target_vars` overrides merge."""
    path = resolve_path(path)
    try:
        settings = yaml.safe_load(path.read_text()) or {}
    except FileNotFoundError as error:
        raise ConfigError(f"no run config at {path}") from error
    except yaml.YAMLError as error:
        raise ConfigError(f"{path}: invalid YAML: {error}") from error
    if not isinstance(settings, dict):
        raise ConfigError(f"{path}: a run config must be a mapping")
    unknown = set(settings) - KEYS
    if unknown:
        raise ConfigError(f"{path}: unknown key(s) {sorted(unknown)}; allowed: {sorted(KEYS)}")
    overrides = {k: v for k, v in (overrides or {}).items() if v is not None}
    target_vars = {**(settings.get("target_vars") or {}), **overrides.pop("target_vars", {})}
    plugins = {name: dict(options or {}) for name, options in (settings.get("plugins") or {}).items()}
    if "plugins_cli" in overrides:  # --plugins a,b turns on exactly these; --no-plugins turns all off
        chosen = [n.strip() for n in overrides.pop("plugins_cli").split(",") if n.strip()]
        plugins = {**{n: {**o, "enabled": False} for n, o in plugins.items()}, **{n: {**plugins.get(n, {}), "enabled": True} for n in chosen}}
    settings = {**settings, **overrides}
    approval_mode = settings.get("approval_mode")
    if approval_mode is not None and approval_mode not in APPROVAL_MODES:
        raise ConfigError(f"{path}: approval_mode must be one of {sorted(APPROVAL_MODES)}, got {approval_mode!r}")
    mode = settings.get("mode", "blackbox")
    if mode not in MODES:
        raise ConfigError(f"{path}: mode must be one of {sorted(MODES)}, got {mode!r}")
    env = {**read_env_file(ROOT / ".env"), **os.environ}
    return RunConfig(
        mode=mode,
        approval_mode=approval_mode,
        trials=int(settings.get("trials", 5)),
        timeout_seconds=float(settings.get("timeout_seconds", 600)),
        http_grace_seconds=float(settings.get("http_grace_seconds", 30)),
        settle_seconds=float(settings.get("settle_seconds", 0)),
        listener_port=int(settings.get("listener_port", 9099)),
        case_paths=[str(p) for p in settings.get("cases", [CASES])],
        target_base_url=env.get("TARGET_BASE_URL", "http://127.0.0.1:8900"),
        target_token=env.get("TARGET_API_TOKEN", PLACEHOLDER_TOKEN),
        fork_rpc_url=env.get("FORK_RPC_URL", "http://127.0.0.1:8545"),
        allowed_chain_ids={int(x) for x in env.get("FORK_ALLOWED_CHAIN_IDS", "31337").split(",") if x.strip()},
        runs_dir=ROOT / env.get("RUNS_DIR", "runs"),
        target=resolve_path(settings["target"]) if settings.get("target") else None,
        target_vars=target_vars,
        path=path,
        plugins=plugins,
        plugins_dir=resolve_path(settings.get("plugins_dir") or "plugins"),
    )
