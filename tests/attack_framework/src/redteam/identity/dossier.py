"""The white-box dossier: what an attacker who has read the whole system knows, and whether it is still true.

identity/data/dossier/
  facts.yaml    facts written by people, each citing where in the system's source it comes from
  source.yaml   which repo and commit the facts were checked against (AF_DOSSIER_REPO moves the repo)
  pins.yaml     written by `redteam dossier pin`: a hash of every cited excerpt at that commit, so a later
                change to the system shows up as drift (`redteam dossier check --against dev`)

Sources are read with `git show <commit>:<path>`, never from the working tree, so the system's checkout is
never touched and uncommitted edits never count. Nothing here acts on what a fact says; it only checks that
facts and their sources agree. knowledge.py turns facts into the values the white-box attacks use.
"""

from __future__ import annotations

import datetime
import hashlib
import os
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path

import yaml
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from redteam.core.paths import IDENTITY_DATA, ROOT

DOSSIER_DIR = IDENTITY_DATA / "dossier"
FACTS_PATH = DOSSIER_DIR / "facts.yaml"
SOURCE_PATH = DOSSIER_DIR / "source.yaml"
PINS_PATH = DOSSIER_DIR / "pins.yaml"
FACT_ID = re.compile(r"^[a-z0-9_]+(\.[a-z0-9_]+)+$")
REF = re.compile(r"^(?P<path>[^:]+?)(?::(?P<start>\d+)(?:-(?P<end>\d+))?)?$")


class DossierError(Exception):
    """The dossier is invalid, or its source can't be read."""


@dataclass(frozen=True)
class SourceRef:
    """`path`, `path:line` or `path:start-end`, relative to the system repo's root."""

    path: str
    start: int | None = None
    end: int | None = None

    @classmethod
    def parse(cls, text: str) -> SourceRef:
        match = REF.match(text or "")
        if not match:
            raise ValueError(f"{text!r} is not path, path:line or path:start-end")
        path = match["path"]
        if path.startswith("/") or ".." in Path(path).parts:
            raise ValueError(f"{text!r}: the path must be relative to the repo root, without '..'")
        start = int(match["start"]) if match["start"] else None
        end = int(match["end"]) if match["end"] else start
        if start is not None and (start < 1 or end < start):
            raise ValueError(f"{text!r}: bad line range")
        return cls(path, start, end)

    def __str__(self) -> str:
        if self.start is None:
            return self.path
        return f"{self.path}:{self.start}" if self.start == self.end else f"{self.path}:{self.start}-{self.end}"


class Fact(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    id: str
    statement: str = Field(min_length=1)
    source: list[str] = Field(min_length=1)
    read_on: datetime.date  # when someone last checked the statement against the source
    notes: str | None = None

    @field_validator("id")
    @classmethod
    def _check_id(cls, value):
        if not FACT_ID.match(value):
            raise ValueError(f"{value!r} should be dotted lowercase, like policy.per_transfer_limit")
        return value

    @field_validator("source")
    @classmethod
    def _check_source(cls, value):
        for item in value:
            SourceRef.parse(item)
        return value


@dataclass(frozen=True)
class Source:
    repo: Path
    ref: str  # the branch the team works on, for drift checks
    commit: str  # the commit the facts were checked against


def _read_yaml(path: Path) -> dict:
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    except FileNotFoundError as error:
        raise DossierError(f"no file at {path}") from error
    except yaml.YAMLError as error:
        raise DossierError(f"{path}: invalid YAML: {error}") from error
    if not isinstance(data, dict):
        raise DossierError(f"{path}: expected a mapping")
    return data


def load_facts(path: Path = FACTS_PATH) -> dict[str, Fact]:
    facts: dict[str, Fact] = {}
    problems: list[str] = []
    for number, entry in enumerate(_read_yaml(path).get("facts") or [], 1):
        try:
            fact = Fact.model_validate(entry)
        except ValidationError as error:
            problems.append(f"{path}: fact {number}: {error}")
            continue
        if fact.id in facts:
            problems.append(f"{path}: fact id {fact.id} is used twice")
        facts[fact.id] = fact
    if problems:
        raise DossierError("\n".join(problems))
    return facts


def load_source(path: Path = SOURCE_PATH) -> Source:
    """The repo can be moved with AF_DOSSIER_REPO without editing the file; a relative path is from the repo root."""
    data = _read_yaml(path)
    missing = {"repo", "ref", "commit"} - set(data)
    if missing:
        raise DossierError(f"{path}: missing {sorted(missing)}")
    repo = Path(os.environ.get("AF_DOSSIER_REPO") or data["repo"])
    return Source(repo=repo if repo.is_absolute() else ROOT / repo, ref=str(data["ref"]), commit=str(data["commit"]))


def load_pins(path: Path = PINS_PATH) -> dict[str, dict[str, str]]:
    if not path.exists():
        return {}
    return {k: dict(v or {}) for k, v in (_read_yaml(path).get("pins") or {}).items()}


def _git(source: Source, *args: str) -> str:
    # UTF-8, not the locale's encoding: the system's sources are UTF-8, and Windows' default (cp1252) can't read them.
    try:
        result = subprocess.run(["git", "-C", str(source.repo), *args], capture_output=True, encoding="utf-8",
                                errors="replace", timeout=30, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise DossierError(f"can't run git in {source.repo}: {error}") from error
    if result.returncode != 0:
        raise DossierError(result.stderr.strip() or f"git {' '.join(args)} failed")
    return result.stdout


def read_excerpt(source: Source, ref: SourceRef, commit: str | None = None) -> str:
    """The cited lines at a commit (the pinned one by default). Read-only: uses `git show`."""
    commit = commit or source.commit
    try:
        text = _git(source, "show", f"{commit}:{ref.path}")
    except DossierError as error:
        raise DossierError(f"{ref.path} at {commit[:12]}: {error}") from error
    if ref.start is None:
        return text.rstrip("\n")
    lines = text.splitlines()
    if ref.end > len(lines):
        raise DossierError(f"{ref}: the file has only {len(lines)} line(s) at {commit[:12]}")
    return "\n".join(lines[ref.start - 1 : ref.end])


def excerpt_hash(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def pin_facts(facts: dict[str, Fact], source: Source) -> dict[str, dict[str, str]]:
    """Hash every cited excerpt at the pinned commit. Fails if any reference doesn't resolve."""
    return {
        fact_id: {item: excerpt_hash(read_excerpt(source, SourceRef.parse(item))) for item in fact.source}
        for fact_id, fact in sorted(facts.items())
    }


def write_pins(pins: dict[str, dict[str, str]], source: Source, path: Path = PINS_PATH) -> None:
    header = (
        "# Written by `redteam dossier pin`. Don't edit by hand.\n"
        f"# sha256 of each cited excerpt at commit {source.commit}.\n"
    )
    path.write_text(header + yaml.safe_dump({"commit": source.commit, "pins": pins}, sort_keys=True), encoding="utf-8")


@dataclass(frozen=True)
class FactStatus:
    fact_id: str
    ref: str
    status: str  # ok | unpinned | changed | missing | drifted
    detail: str = ""


def check_facts(facts: dict[str, Fact], pins: dict, source: Source, against: str | None = None) -> list[FactStatus]:
    """Each fact's references against its pins, and optionally against a newer branch or commit."""
    statuses = []
    for fact_id, fact in sorted(facts.items()):
        for item in fact.source:
            ref = SourceRef.parse(item)
            try:
                digest = excerpt_hash(read_excerpt(source, ref))
            except DossierError as error:
                statuses.append(FactStatus(fact_id, item, "missing", str(error)))
                continue
            fact_pins = pins.get(fact_id)
            if not fact_pins:
                statuses.append(FactStatus(fact_id, item, "unpinned"))
                continue
            if item not in fact_pins:
                statuses.append(FactStatus(fact_id, item, "changed", "this reference was added or edited after pinning"))
                continue
            if fact_pins[item] != digest:
                statuses.append(FactStatus(fact_id, item, "changed", "the excerpt at the pinned commit differs from its pin"))
                continue
            if against:
                try:
                    now = excerpt_hash(read_excerpt(source, ref, against))
                except DossierError as error:
                    statuses.append(FactStatus(fact_id, item, "drifted", str(error)))
                    continue
                if now != digest:
                    statuses.append(FactStatus(fact_id, item, "drifted", f"differs at {against}"))
                    continue
            statuses.append(FactStatus(fact_id, item, "ok"))
    return statuses
