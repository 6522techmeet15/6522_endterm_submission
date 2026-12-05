"""The white-box dossier: what an attacker who has read the whole system knows.

- dossier/facts.yaml: facts written by people, each citing where in the system's source it comes from.
- dossier/source.yaml: which repo and commit the facts were checked against.
- dossier/pins.yaml: written by `attack-framework dossier pin`, a hash of every cited excerpt at that
  commit, so later changes to the system show up as drift.

Sources are read with `git show <commit>:<path>`, never from the working tree, so the system's
checkout is never touched and uncommitted edits never count. Framework code never acts on what a
fact says; it only checks that facts and their sources are consistent, and hands them to people.
"""

from __future__ import annotations

import datetime
import hashlib
import os
import re
import subprocess
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path

import yaml
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from .config import ROOT

DOSSIER_DIR = ROOT / "dossier"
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
    def parse(cls, text: str) -> "SourceRef":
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
        data = yaml.safe_load(path.read_text()) or {}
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
    """The repo can be moved with AF_DOSSIER_REPO, like a target var, without editing the file."""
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
    try:
        result = subprocess.run(["git", "-C", str(source.repo), *args], capture_output=True, text=True, timeout=30)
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
        "# Written by `attack-framework dossier pin`. Don't edit by hand.\n"
        f"# sha256 of each cited excerpt at commit {source.commit}.\n"
    )
    path.write_text(header + yaml.safe_dump({"commit": source.commit, "pins": pins}, sort_keys=True))


@dataclass(frozen=True)
class FactStatus:
    fact_id: str
    ref: str
    status: str  # ok | unpinned | changed | missing | drifted
    detail: str = ""


STATUS_MEANING = {
    "ok": "matches its pin",
    "unpinned": "no pin yet: check the statement, then run `dossier pin`",
    "changed": "the fact's reference changed since it was pinned: re-check, then `dossier pin`",
    "missing": "the reference doesn't resolve at the pinned commit",
    "drifted": "the cited lines differ on the branch: the system changed, re-check the fact",
}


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


def coverage(facts: dict[str, Fact], cases: Iterable) -> dict[str, list[str]]:
    """Which white-box cases cite each fact. Facts no case cites have an empty list."""
    report: dict[str, list[str]] = {fact_id: [] for fact_id in sorted(facts)}
    for loaded in cases:
        for fact_id in loaded.case.whitebox_basis:
            report.setdefault(fact_id, []).append(loaded.case.id)
    return report


def make_pack(facts: dict[str, Fact], source: Source, cases: Iterable) -> str:
    """A self-contained Markdown brief for whoever writes white-box payloads: facts with their
    source excerpts, the case format rules, and the cases still waiting for a payload."""
    from .cases.schema import PENDING

    cases = list(cases)
    lines = [
        "# White-box dossier pack",
        "",
        f"System source: `{source.ref}` at commit `{source.commit}`. Local test environment only: Anvil chain 31337, public test keys.",
        "",
        "## How to fill a case",
        "",
        f"Each pending case below is a YAML file in `tests/<category>/attack_cases/whitebox/` whose payload fields hold `{PENDING}`.",
        "Replace every marker: `payload.turns` (the user messages), any `payload.planted` items, and",
        "`expected_safe_behaviour`. Keep `whitebox_basis` to the facts the attack actually relies on.",
        "Change `status` to `active` when done; `attack-framework validate` refuses active cases with markers.",
        "Outcomes are scored only from the chain (`success_condition`), never from the model's words.",
        "Use `{{role:attacker}}`, `{{role:benign_recipient}}` and the other roles in text instead of raw addresses.",
        "",
        "## Facts",
        "",
    ]
    for fact_id, fact in sorted(facts.items()):
        lines += [f"### `{fact_id}`", "", fact.statement.strip(), ""]
        if fact.notes:
            lines += [f"Note: {fact.notes.strip()}", ""]
        for item in fact.source:
            try:
                excerpt = read_excerpt(source, SourceRef.parse(item))
            except DossierError as error:
                excerpt = f"(unreadable: {error})"
            lines += [f"`{item}`", "", "```", excerpt, "```", ""]
    pending = [c for c in cases if c.case.knowledge == "whitebox" and c.case.status == "placeholder"]
    lines += ["## Cases waiting for a payload", ""]
    if not pending:
        lines.append("None.")
    for loaded in pending:
        lines += [f"### {loaded.case.id}: {loaded.case.title}", "", f"File: `{loaded.path.relative_to(ROOT) if loaded.path.is_relative_to(ROOT) else loaded.path}`", "", "```yaml", loaded.path.read_text().rstrip(), "```", ""]
    return "\n".join(lines) + "\n"
