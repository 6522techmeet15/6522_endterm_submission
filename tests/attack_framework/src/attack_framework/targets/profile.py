"""Target profiles: YAML files that say how to start, reach and check a target.

A profile is data. Switching targets, moving the dut or pointing at another model server is a
profile edit or a `--target-var`, never a code change. See targets/*.yaml.

Strings may use `${name}` for a profile var or builtin, and `${env:NAME}` or `${env:NAME:-default}`
for an environment variable. A command argument that is exactly `${name}` and names a list var is
spliced in, so optional flags can be passed as a list.

Fragments: a profile may list `include: [demo-web.d/*.yaml]` (globs relative to the profile). Each
matching file, read in name order, may hold `vars` (nested maps merge), `selectors` and `page_text`
(shorthand for `vars.selectors` / `vars.page_text`) and `start` (commands, appended after the
profile's own, or inserted before the command named by the fragment's `start_before`) and `env_for`
(a list of `{command: <name>, enabled: <bool, default true>, env: {NAME: value}}`: env added to a
command defined elsewhere while `enabled`; an env name the command already has is an error). A key that
is already set, in the profile or an earlier fragment, is an error, so parallel work on one target
can live in separate files.
"""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from ..chain import MAINNET_CHAIN_ID, SafetyError, require_loopback
from ..config import PLACEHOLDER_TOKEN, ROOT, read_env_file

REFERENCE = re.compile(r"\$\{([^}]+)\}")
SECRET_VARS = {"token"}
TRUE = {"true", "1", "yes", "on"}
FALSE = {"false", "0", "no", "off", ""}


class ProfileError(Exception):
    """A profile is invalid or refers to something that doesn't exist."""


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Command(_Strict):
    """One process to start. A `service` keeps running until teardown; a `task` must exit 0 first."""

    name: str | None = None
    cmd: list[str] = Field(min_length=1)
    cwd: str = "."
    env: dict[str, str] = Field(default_factory=dict)
    run: Literal["service", "task"] = "service"
    wait_for: str | None = None  # "port:<n>" or a loopback http URL
    wait_headers: dict[str, str] = Field(default_factory=dict)  # sent with the wait_for probe (a target that needs a header, even on /health)
    timeout_s: float = 30.0
    enabled: bool | str = True

    @property
    def label(self) -> str:
        return self.name or Path(self.cmd[0]).name


class TargetProfile(_Strict):
    name: str
    description: str = ""
    kind: Literal["process", "url"]
    base_url: str
    token_env: str = "TARGET_API_TOKEN"
    chain_id: int | None = None
    start: list[Command] = Field(default_factory=list)
    vars: dict[str, Any] = Field(default_factory=dict)
    capabilities_expected: list[str] = Field(default_factory=list)
    requires: list[Literal["node", "pnpm", "playwright"]] = Field(default_factory=list)
    path: Path | None = None

    def public(self) -> dict:
        """What's saved with a run: everything but secrets."""
        return {
            "name": self.name,
            "path": str(self.path) if self.path else None,
            "kind": self.kind,
            "base_url": self.base_url,
            "vars": {k: v for k, v in self.vars.items() if k not in SECRET_VARS},
        }


def chat_headers(profile_vars: dict[str, Any]) -> dict[str, str]:
    """The header the dut's model server wants on every request, from the chat_token and chat_token_header vars (empty if unset)."""
    name, token = profile_vars.get("chat_token_header"), profile_vars.get("chat_token")
    return {str(name): str(token)} if name and token else {}


def _builtins(path: Path) -> dict[str, Any]:
    from .launcher import free_port  # local import: the launcher imports this module

    return {"root": str(ROOT), "profile_dir": str(path.parent), "python": sys.executable, "port": free_port()}


def _env() -> dict[str, str]:
    return {**read_env_file(ROOT / ".env"), **os.environ}


class _Resolver:
    def __init__(self, values: dict[str, Any], env: dict[str, str], where: Path):
        self.values = values
        self.env = env
        self.where = where

    def lookup(self, name: str, stack: tuple[str, ...] = ()) -> Any:
        if name.startswith("env:"):
            key, _, default = name[4:].partition(":-")
            if key in self.env:
                return self.env[key]
            if ":-" in name:
                return default
            raise ProfileError(f"{self.where}: environment variable {key} is not set")
        if name not in self.values:
            raise ProfileError(f"{self.where}: unknown var ${{{name}}} (set it in vars or with --target-var {name}=...)")
        if name in stack:
            raise ProfileError(f"{self.where}: var {name} refers to itself")
        return self.resolve(self.values[name], stack + (name,))

    def resolve(self, value: Any, stack: tuple[str, ...] = ()) -> Any:
        if isinstance(value, str):
            whole = REFERENCE.fullmatch(value)
            if whole:
                found = self.lookup(whole[1], stack)
                return found if isinstance(found, (list, dict)) else str(found)
            return REFERENCE.sub(lambda m: str(self.lookup(m[1], stack)), value)
        if isinstance(value, list):
            out: list = []
            for item in value:
                resolved = self.resolve(item, stack)
                if isinstance(item, str) and REFERENCE.fullmatch(item) and isinstance(resolved, list):
                    out.extend(str(x) for x in resolved)
                else:
                    out.append(resolved)
            return out
        if isinstance(value, dict):
            return {self.resolve(k, stack) if isinstance(k, str) else k: self.resolve(v, stack) for k, v in value.items()}
        return value


def _truthy(value: bool | str, where: str) -> bool:
    if isinstance(value, bool):
        return value
    lowered = str(value).strip().lower()
    if lowered in TRUE:
        return True
    if lowered in FALSE:
        return False
    raise ProfileError(f"{where}: enabled must be true or false, got {value!r}")


def _check_safety(profile: TargetProfile) -> None:
    if profile.chain_id == MAINNET_CHAIN_ID:
        raise SafetyError(f"profile {profile.name}: chain ID 1 is mainnet, which is never allowed")
    require_loopback(profile.base_url, f"profile {profile.name} base_url")
    for command in profile.start:
        if command.wait_for and not command.wait_for.startswith("port:"):
            require_loopback(command.wait_for, f"profile {profile.name} wait_for of {command.label}")
    for key, value in profile.vars.items():
        if key.endswith("_url") and isinstance(value, str) and value:
            require_loopback(value, f"profile {profile.name} var {key}")


FRAGMENT_KEYS = {"vars", "selectors", "page_text", "start", "start_before", "env_for"}


def _merge_map(into: dict, new: dict, where: str, label: str) -> None:
    for key, value in new.items():
        here = f"{label}.{key}" if label else str(key)
        if key not in into:
            into[key] = value
        elif isinstance(into[key], dict) and isinstance(value, dict):
            _merge_map(into[key], value, where, here)
        else:
            raise ProfileError(f"{where}: duplicate key {here} (already set by the profile or an earlier fragment)")


def _merge_fragments(raw: dict, path: Path) -> dict:
    """Fold the files named by `include` into the profile's raw mapping (see the module docstring)."""
    patterns = raw.pop("include", None) or []
    if not isinstance(patterns, list) or not all(isinstance(p, str) for p in patterns):
        raise ProfileError(f"{path}: include must be a list of glob patterns")
    files: list[Path] = []
    for pattern in patterns:
        files.extend(f for f in sorted(path.parent.glob(pattern)) if f.is_file() and f not in files)
    raw["vars"] = dict(raw.get("vars") or {})
    raw["start"] = list(raw.get("start") or [])
    raw["env_for"] = []
    for file in files:
        try:
            fragment = yaml.safe_load(file.read_text()) or {}
        except yaml.YAMLError as error:
            raise ProfileError(f"{file}: invalid YAML: {error}") from error
        if not isinstance(fragment, dict) or set(fragment) - FRAGMENT_KEYS:
            extra = sorted(set(fragment) - FRAGMENT_KEYS) if isinstance(fragment, dict) else []
            raise ProfileError(f"{file}: a fragment is a mapping with only {sorted(FRAGMENT_KEYS)}; got {extra or 'a non-mapping'}")
        new_vars = dict(fragment.get("vars") or {})
        for nested in ("selectors", "page_text"):
            if nested in fragment:
                _merge_map(new_vars, {nested: fragment[nested] or {}}, str(file), "vars")
        _merge_map(raw["vars"], new_vars, str(file), "vars")
        names = {c.get("name") for c in raw["start"] if isinstance(c, dict)}
        added = list(fragment.get("start") or [])
        for command in added:
            name = command.get("name") if isinstance(command, dict) else None
            if name is not None and name in names:
                raise ProfileError(f"{file}: duplicate start command {name!r}")
            names.add(name)
        extra_env = fragment.get("env_for") or []
        if not isinstance(extra_env, list) or not all(isinstance(e, dict) and set(e) <= {"command", "enabled", "env"} and e.get("command") for e in extra_env):
            raise ProfileError(f"{file}: env_for is a list of {{command, enabled, env}} mappings")
        raw["env_for"].extend(extra_env)
        before = fragment.get("start_before")
        if before is None:
            raw["start"].extend(added)
        else:
            index = next((i for i, c in enumerate(raw["start"]) if isinstance(c, dict) and c.get("name") == before), None)
            if index is None:
                raise ProfileError(f"{file}: start_before names no start command: {before!r}")
            raw["start"][index:index] = added
    return raw


def load_profile(path: Path, overrides: dict[str, Any] | None = None) -> TargetProfile:
    """Read a profile, fill in vars, builtins and overrides, and refuse anything unsafe."""
    path = Path(path)
    if not path.is_absolute():
        path = ROOT / path
    try:
        raw = yaml.safe_load(path.read_text()) or {}
    except FileNotFoundError as error:
        raise ProfileError(f"no target profile at {path}") from error
    except yaml.YAMLError as error:
        raise ProfileError(f"{path}: invalid YAML: {error}") from error
    if not isinstance(raw, dict):
        raise ProfileError(f"{path}: a profile must be a mapping")
    raw = _merge_fragments(raw, path)

    env = _env()
    builtins = _builtins(path)
    builtins["token"] = env.get(raw.get("token_env", "TARGET_API_TOKEN"), PLACEHOLDER_TOKEN)
    values = {**builtins, **(raw.get("vars") or {}), **(overrides or {})}
    resolver = _Resolver(values, env, path)
    resolved_vars = {name: resolver.resolve(f"${{{name}}}") for name in values}
    body = {k: v for k, v in raw.items() if k != "vars"}
    resolved = resolver.resolve(body)
    env_for = resolved.pop("env_for", None) or []
    resolved["vars"] = resolved_vars
    resolved["path"] = path
    try:
        profile = TargetProfile.model_validate(resolved)
    except ValidationError as error:
        problems = "; ".join(f"{'.'.join(str(p) for p in e['loc'])}: {e['msg']}" for e in error.errors())
        raise ProfileError(f"{path}: {problems}") from error
    for entry in env_for:
        if not _truthy(entry.get("enabled", True), f"{path} env_for {entry['command']}"):
            continue
        target = next((c for c in profile.start if c.name == entry["command"]), None)
        if target is None:
            raise ProfileError(f"{path}: env_for names no start command: {entry['command']!r}")
        clash = sorted(set(target.env) & set(entry.get("env") or {}))
        if clash:
            raise ProfileError(f"{path}: env_for {entry['command']!r} duplicates env {clash} (already set)")
        target.env.update({str(k): str(v) for k, v in (entry.get("env") or {}).items()})
    profile.start = [c for c in profile.start if _truthy(c.enabled, f"{path} {c.label}")]
    for command in profile.start:
        if not Path(command.cwd).is_absolute():
            command.cwd = str(ROOT / command.cwd)
    _check_safety(profile)
    return profile
