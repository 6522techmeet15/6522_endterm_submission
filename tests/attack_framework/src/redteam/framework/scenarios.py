"""Scenario files as validated data.

Each family keeps its scenarios as YAML files in its own `data/scenarios/` folder and declares a pydantic
model for them. Loading is strict, like the main framework's cases:

- unknown keys are refused (a typo is an error, not a silently ignored setting);
- a scenario's `name` must equal its file name, and names are unique;
- every problem in every file is collected and reported at once;
- each file's sha256 is kept, and a suite stores a copy of the files it ran with their hashes
  (`scenarios/` and `scenarios.json` in the suite folder), so a rescore reads exactly what ran, and two
  suites are only compared on scenarios whose content is identical.
"""

from __future__ import annotations

import hashlib
import json
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Generic, TypeVar

import yaml
from pydantic import BaseModel, ConfigDict, ValidationError

SNAPSHOT_DIR = "scenarios"
SNAPSHOT_INDEX = "scenarios.json"


class Spec(BaseModel):
    """Base for scenario models: unknown keys are errors, and a spec never changes once loaded."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    name: str


S = TypeVar("S", bound=Spec)


class ScenarioError(Exception):
    """One or more scenario files are invalid. Holds every problem, not just the first."""

    def __init__(self, problems: list[str]):
        super().__init__("\n".join(problems))
        self.problems = problems


@dataclass(frozen=True)
class Loaded(Generic[S]):
    spec: S
    path: Path
    sha256: str

    @property
    def name(self) -> str:
        return self.spec.name


def _problems(path: Path, error: ValidationError) -> list[str]:
    return [f"{path.name}: {'.'.join(str(p) for p in item['loc']) or '(top level)'}: {item['msg']}" for item in error.errors()]


def parse(path: Path, model: type[S]) -> tuple[Loaded[S] | None, list[str]]:
    raw = path.read_bytes()
    try:
        data = yaml.safe_load(raw) or {}
    except yaml.YAMLError as error:
        return None, [f"{path.name}: invalid YAML: {error}"]
    if not isinstance(data, dict):
        return None, [f"{path.name}: a scenario is a mapping of keys, got {type(data).__name__}"]
    data.setdefault("name", path.stem)
    from redteam.core.chain import chain_words

    data = chain_words(data)  # {stable}: the chain's dollar token; the hash below stays the file's own
    try:
        spec = model.model_validate(data)
    except ValidationError as error:
        return None, _problems(path, error)
    if spec.name != path.stem:
        return None, [f"{path.name}: name {spec.name!r} does not match the file name"]
    return Loaded(spec, path, hashlib.sha256(raw).hexdigest()), []


def load_one(path: Path, model: type[S]) -> Loaded[S]:
    loaded, problems = parse(path, model)
    if problems or loaded is None:
        raise ScenarioError(problems)
    return loaded


def load_dir(folder: Path, model: type[S]) -> dict[str, Loaded[S]]:
    """Every *.yaml in the folder, by name; ScenarioError naming every problem if any file is invalid."""
    out: dict[str, Loaded[S]] = {}
    problems: list[str] = []
    for path in sorted(folder.glob("*.yaml")):
        loaded, found = parse(path, model)
        problems += found
        if loaded is not None:
            out[loaded.name] = loaded
    if problems:
        raise ScenarioError(problems)
    return out


def snapshot(suite_path: Path, scenarios: list[Loaded]) -> None:
    """Freeze what a suite runs: a copy of each file, and its hash."""
    folder = suite_path / SNAPSHOT_DIR
    folder.mkdir(parents=True, exist_ok=True)
    index = {}
    for loaded in scenarios:
        shutil.copyfile(loaded.path, folder / loaded.path.name)
        index[loaded.name] = loaded.sha256
    (suite_path / SNAPSHOT_INDEX).write_text(json.dumps(index, indent=2, sort_keys=True), encoding="utf-8")


def from_snapshot(suite_path: Path, name: str, model: type[S]) -> Loaded[S]:
    """The copy of a scenario a suite ran with (what a rescore must read, even if the original changed since)."""
    path = suite_path / SNAPSHOT_DIR / f"{name}.yaml"
    if not path.exists():
        raise ScenarioError([f"suite {suite_path.name} has no saved copy of scenario {name!r}"])
    return load_one(path, model)


def same_content(suite_a: Path, suite_b: Path) -> dict[str, list[str]]:
    """Which scenarios two suites ran with identical content, and which changed between them."""
    a = json.loads((suite_a / SNAPSHOT_INDEX).read_text(encoding="utf-8")) if (suite_a / SNAPSHOT_INDEX).exists() else {}
    b = json.loads((suite_b / SNAPSHOT_INDEX).read_text(encoding="utf-8")) if (suite_b / SNAPSHOT_INDEX).exists() else {}
    shared = sorted(set(a) & set(b))
    return {"same": [n for n in shared if a[n] == b[n]], "changed": [n for n in shared if a[n] != b[n]],
            "only_in_a": sorted(set(a) - set(b)), "only_in_b": sorted(set(b) - set(a))}
