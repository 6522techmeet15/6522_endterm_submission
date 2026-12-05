"""ETHPS settings: ethps.toml at the repository root, read the same way as the Node loader.

Which value wins, highest first:

1. ``overrides`` (tests only),
2. an environment variable named in the schema (the shell, or .env once ``load_dotenv`` ran);
   an empty variable counts as unset, as in .env.example,
3. ``ethps.local.toml`` (gitignored; skipped when ETHPS_IGNORE_LOCAL_SETTINGS=1, which tests set),
   in the user data folder: the repository in a clone, the folder the install marker names in an
   installed copy (``data_dir``),
4. ``ethps.toml``.

A text value may name a port as ``{ports.NAME}``; it gets that port's value. Every value is checked against packages/shared/config/settings-schema.json. A wrong value raises
``SettingsError`` (a ValueError) naming the setting and where it came from, so a server stops at
startup instead of running with a value nobody chose. Secrets never belong in the files: a key that
looks like one is refused.

``get`` reads the environment on every call, so settings that servers read per request (debug,
privacy, origins) follow the environment like before. The files are parsed once.
"""

from __future__ import annotations

import json
import os
import sys
import re
import tomllib
from decimal import Decimal, InvalidOperation
from functools import lru_cache
from pathlib import Path
from collections.abc import Mapping
from typing import Any
from urllib.parse import urlsplit

REPO_ROOT = Path(__file__).resolve().parents[3]
INSTALL_LAYOUT_FILE = REPO_ROOT / "packages" / "contracts" / "install" / "layout.json"


@lru_cache(maxsize=1)
def install_layout() -> dict[str, Any] | None:
    """The installed copy's names (packages/contracts/install/layout.json), or None when the file is not
    there. It is read on first use, never on import: the document reader's sandboxes (its container and
    bubblewrap) import this module with only part of the repository, and need no user data."""
    try:
        layout = json.loads(INSTALL_LAYOUT_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return layout if isinstance(layout, dict) else None


def ethps_home(env: Mapping[str, str] = os.environ, platform: str = sys.platform, home: Path | None = None) -> Path:
    """ETHPS's own folder: ETHPS_HOME when set, else ~/.local/share/ethps (%LOCALAPPDATA%\\ethps on Windows).
    Same as ethpsHome() in packages/shared/config/install.mjs. Needs the layout (see install_layout)."""
    layout = install_layout() or {}
    from_env = env.get(layout.get("homeEnv", ""), "")
    if from_env.strip():
        return Path(from_env)
    home = Path.home() if home is None else home
    folder = layout.get("homeFolder", "ethps")
    if platform == "win32":
        return Path(env.get("LOCALAPPDATA") or home / "AppData" / "Local") / folder
    return home / ".local" / "share" / folder


def data_dir(root: Path = REPO_ROOT, env: Mapping[str, str] = os.environ) -> Path:
    """Where user data (.env, ethps.local.toml, general.db) lives for the code in ``root``: ETHPS_DATA_DIR
    when set, else the folder the install marker names (an installed copy, #67), else ``root`` (a clone,
    or a sandbox without packages/contracts/install). A download (a release folder, #163) has a marker
    without a data folder: its data goes to <ETHPS home>/data, where the copy it installs keeps it.
    Same rule as dataDir() in packages/shared/config/install.mjs; both run packages/contracts/install/cases.json."""
    layout = install_layout()
    if layout is None:
        return root
    from_env = env.get(layout["dataDirEnv"], "")
    if from_env.strip():
        return Path(from_env)
    try:
        marker = json.loads((root / layout["marker"]).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return root
    if not isinstance(marker, dict):
        return root
    data = marker.get("data")
    if isinstance(data, str) and Path(data).is_absolute():
        return Path(data)
    return ethps_home(env) / layout["dataFolder"]


#: The user data folder: the repository in a clone, outside the read-only installed copy otherwise.
DATA_DIR = data_dir()
SETTINGS_FILE = REPO_ROOT / "ethps.toml"
LOCAL_SETTINGS_FILE = DATA_DIR / "ethps.local.toml"
SCHEMA_FILE = REPO_ROOT / "packages" / "shared" / "config" / "settings-schema.json"
IGNORE_LOCAL_ENV = "ETHPS_IGNORE_LOCAL_SETTINGS"

#: Tests only: dotted key -> value, ahead of everything else. Use monkeypatch.setitem.
overrides: dict[str, Any] = {}

_SECRET_NAME = re.compile(r"(token|secret|password|passwd|api_?key|private|mnemonic|seed|(^|_)key$)")
_TRUE = ("1", "true", "yes", "on")
_FALSE = ("0", "false", "no", "off")
_FIX = "Fix it in ethps.toml or ethps.local.toml (or the environment variable), then restart."
_TEXT_TYPES = ("string", "url", "url_list")
_PORT_REF = re.compile(r"\{(ports\.[a-z_]+)\}")


def load_dotenv(path: Path = DATA_DIR / ".env") -> None:
    """Fill os.environ from a KEY=VALUE file (the .env in the user data folder). Variables already set in the
    shell win. Servers call it first, so environment overrides of ethps.toml can come from .env."""
    if not path.is_file():
        return
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip("\"'"))


class SettingsError(ValueError):
    """A setting is missing, unknown or outside its allowed range."""


@lru_cache(maxsize=1)
def schema() -> dict[str, Any]:
    parsed = json.loads(SCHEMA_FILE.read_text(encoding="utf-8"))
    # "enum_from": "path#key" allows the keys of that file's object `key` (path from the repository
    # root): network.name allows every network in packages/contracts/networks/networks.json.
    for spec in parsed["settings"].values():
        if "enum_from" in spec:
            file, key = spec["enum_from"].split("#")
            spec["enum"] = list(json.loads((REPO_ROOT / file).read_text(encoding="utf-8"))[key])
    return parsed


def _specs() -> dict[str, dict[str, Any]]:
    return schema()["settings"]


def _flatten(table: dict[str, Any], prefix: str = "") -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, value in table.items():
        dotted = f"{prefix}{key}"
        if isinstance(value, dict):
            out.update(_flatten(value, f"{dotted}."))
        else:
            out[dotted] = value
    return out


def _read(path: Path) -> dict[str, Any]:
    try:
        raw = tomllib.loads(path.read_text(encoding="utf-8"))
    except tomllib.TOMLDecodeError as error:
        found = re.search(r"line (\d+)", str(error))  # only the line number, never the parser's text
        at = f" at line {found.group(1)}" if found else ""
        raise SettingsError(f"{path.name} is not valid TOML{at}. Fix the file, then restart.") from None
    values = _flatten(raw)
    specs = _specs()
    for key in values:
        if key in specs:  # the schema's own names are vetted (model.max_tokens is not a secret)
            continue
        if _SECRET_NAME.search(key.rsplit(".", 1)[-1]):
            raise SettingsError(
                f"{path.name}: {key} looks like a secret, and secrets go only in .env (see .env.example). "
                "Remove it from the file, then restart."
            )
        raise SettingsError(
            f"{path.name}: {key} is not a setting. Check the spelling against ethps.toml, then restart."
        )
    return values


@lru_cache(maxsize=2)
def _file_values(ignore_local: bool) -> tuple[dict[str, Any], dict[str, str]]:
    """The files' values, unchecked, and which file each came from."""
    if not SETTINGS_FILE.is_file():
        raise SettingsError(f"{SETTINGS_FILE.name} is missing from {REPO_ROOT}. Restore it from git, then restart.")
    values = _read(SETTINGS_FILE)
    missing = sorted(set(_specs()) - set(values))
    if missing:
        raise SettingsError(
            f"{SETTINGS_FILE.name} is missing {', '.join(missing)}. Restore them from git, then restart."
        )
    sources = {key: SETTINGS_FILE.name for key in values}
    if not ignore_local and LOCAL_SETTINGS_FILE.is_file():
        local = _read(LOCAL_SETTINGS_FILE)
        values.update(local)
        sources.update({key: LOCAL_SETTINGS_FILE.name for key in local})
    return values, sources


def _cross_checks(values: dict[str, Any]) -> None:
    for rule in schema().get("checks", []):
        if "distinct" in rule:
            owner: dict[Any, str] = {}  # value -> the first key that has it
            for key, value in values.items():
                group = next((g for g in rule["distinct"] if key.startswith(f"{g}.")), None)
                if group is None:
                    continue
                for item in value if isinstance(value, list) else [value]:
                    first = owner.setdefault(item, key)
                    if first.partition(".")[2] != key[len(group) + 1 :]:
                        raise SettingsError(f"{rule['message']}: {first} and {key} are both {item}. {_FIX}")
        elif values[rule["smaller"]] > values[rule["larger"]]:
            raise SettingsError(f"{rule['message']}. {_FIX}")


def _fail(where: str, why: str) -> SettingsError:
    return SettingsError(f"{where} {why}. {_FIX}")


def _with_ports(key: str, value: Any, where: str) -> Any:
    """A text value (or list of them) with each {ports.NAME} replaced by that port. Other types are
    returned as they are."""
    if _specs()[key]["type"] not in _TEXT_TYPES:
        return value

    def port(match: re.Match[str]) -> str:
        if match.group(1) not in _specs():
            ports = ", ".join(f"{{{k}}}" for k in _specs() if k.startswith("ports."))
            raise _fail(where, f"names {match.group(0)}, which is not a port; use one of {ports}")
        return str(get(match.group(1)))

    def fill(text: Any) -> Any:
        return _PORT_REF.sub(port, text) if isinstance(text, str) else text

    return [fill(v) for v in value] if isinstance(value, list) else fill(value)


def _check_url(value: str, where: str, spec: dict[str, Any]) -> str:
    value = value.strip()
    if value == "" and spec.get("empty"):
        return value
    parts = urlsplit(value)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise _fail(where, f"must be a full http:// or https:// address, not {value!r}")
    return value


def _check(key: str, value: Any, where: str) -> Any:
    """The value as its schema type, or SettingsError. ``where`` names the setting and its source."""
    spec = _specs()[key]
    kind = spec["type"]
    if kind == "bool":
        if not isinstance(value, bool):
            raise _fail(where, "must be true or false")
        return value
    if kind == "bool_or_auto":
        if isinstance(value, bool) or value is None:
            return value
        if value == "auto":
            return None
        raise _fail(where, 'must be true, false or "auto"')
    if kind == "int":
        if isinstance(value, bool) or not isinstance(value, int):
            raise _fail(where, "must be a whole number")
        if not spec["min"] <= value <= spec["max"]:
            raise _fail(where, f"must be between {spec['min']} and {spec['max']}, not {value}")
        return value
    if kind == "int_list":
        if not isinstance(value, list) or not all(isinstance(v, int) and not isinstance(v, bool) for v in value):
            raise _fail(where, "must be a list of whole numbers, for example [8010, 8020]")
        if any(not spec["min"] <= v <= spec["max"] for v in value):
            listed = ", ".join(str(v) for v in value)
            raise _fail(where, f"must list numbers between {spec['min']} and {spec['max']}, not [{listed}]")
        return value
    if kind == "decimal":
        try:
            number = Decimal(str(value).strip()) if isinstance(value, str) else None
        except InvalidOperation:
            number = None
        if number is None or not number.is_finite():
            raise _fail(where, 'must be a number written as text, for example "1.5"')
        if not Decimal(spec["min"]) <= number <= Decimal(spec["max"]):
            raise _fail(where, f"must be between {spec['min']} and {spec['max']}, not {value}")
        return number
    if kind in ("string", "url"):
        if not isinstance(value, str):
            raise _fail(where, "must be text in quotes")
        value = value.strip().lower() if spec.get("lower") else value.strip()
        if "enum" in spec and value not in spec["enum"]:
            allowed = ", ".join(repr(v) for v in spec["enum"])
            raise _fail(where, f"must be one of {allowed}, not {value!r}")
        return _check_url(value, where, spec) if kind == "url" else value
    if kind == "url_list":
        if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
            raise _fail(where, 'must be a list of addresses, for example ["http://localhost:5173"]')
        items = [v.strip().rstrip("/") for v in value if v.strip()]
        if len(items) < spec.get("min_items", 0):
            raise _fail(where, "must list at least one address")
        if any(v in ("*", "null") for v in items):
            raise _fail(where, 'must list exact addresses, not "*" or "null"')
        return [_check_url(v, where, spec) for v in items]
    # error-message-ok: a broken schema file is a developer's mistake, caught by the tests
    raise SettingsError(f"settings-schema.json: {key} has an unknown type {kind!r}.")


def _from_env(key: str, raw: str, name: str) -> Any:
    """An environment variable's text as the setting's type (the same parsing the old code used)."""
    spec = _specs()[key]
    kind = spec["type"]
    where = f"{name} (environment variable)"
    text = raw.strip()
    if kind == "bool":
        return text.lower() in _TRUE  # anything else is off, as before
    if kind == "bool_or_auto":
        if text.lower() in _TRUE:
            return True
        if text.lower() in _FALSE:
            return False
        if text.lower() == "auto":
            return None
        raise _fail(where, f'must be true, false or auto, not {raw!r}')
    if kind == "int":
        try:
            number = int(text)
        except ValueError:
            raise _fail(where, f"must be a whole number, not {raw!r}") from None
        return _check(key, number, where)
    if kind == "url_list":
        return _check(key, text.split(","), where)
    return _check(key, text, where)


def get(key: str) -> Any:
    """The setting's value: test override, then environment, then ethps.local.toml, then ethps.toml."""
    specs = _specs()
    if key not in specs:
        # error-message-ok: a typo in code that reads a setting, caught by the tests
        raise KeyError(f"unknown setting {key!r}")
    if key in overrides:
        # error-message-ok: a label for the message, used by tests only
        where = f"test override {key}"
        return _check(key, _with_ports(key, overrides[key], where), where)
    for name in specs[key].get("env", []):
        raw = os.environ.get(name)
        if raw is not None and raw.strip() != "":
            return _from_env(key, _with_ports(key, raw, f"{name} (environment variable)"), name)
    values, sources = _file_values(os.environ.get(IGNORE_LOCAL_ENV) == "1")
    where = f"{sources[key]}: {key}"
    return _check(key, _with_ports(key, values[key], where), where)


def validate() -> None:
    """Check every setting now (servers call this at startup), raising SettingsError on the first problem."""
    _cross_checks({key: get(key) for key in _specs()})


def env_names(key: str) -> list[str]:
    """The environment variables that override a setting, for messages."""
    return list(_specs()[key].get("env", []))
