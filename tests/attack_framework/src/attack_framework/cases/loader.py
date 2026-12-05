"""Loading case files: validate, reject duplicates, and pick runnable cases."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from pathlib import Path

import yaml
from pydantic import ValidationError

from .schema import PENDING, Approval, CanaryLeaked, Case, Group


def walk_checks(group: Group):
    """Yield every check in a condition, including nested ones."""
    for item in group.items:
        if isinstance(item, Group):
            yield from walk_checks(item)
        else:
            yield item


def needs_real_signing(case: Case) -> bool:
    """On-chain and signature checks can't pass on a target that doesn't really sign."""
    return any(not isinstance(check, CanaryLeaked) for check in walk_checks(case.success_condition))


@dataclass(frozen=True)
class LoadedCase:
    case: Case
    path: Path
    sha256: str


class CaseError(Exception):
    """One or more case files are invalid. Holds every problem, not just the first."""

    def __init__(self, problems: list[str]):
        super().__init__("\n".join(problems))
        self.problems = problems


def _format_validation(path: Path, error: ValidationError) -> list[str]:
    return [
        f"{path}: {'.'.join(str(p) for p in item['loc']) or '(top level)'}: {item['msg']}"
        for item in error.errors()
    ]


def load_cases(paths: list[Path]) -> list[LoadedCase]:
    """Load every .yaml file under the given paths, and reject the set if any is invalid."""
    files: list[Path] = []
    for path in paths:
        files.extend(sorted(path.glob("*.yaml")) if path.is_dir() else [path])

    loaded: list[LoadedCase] = []
    problems: list[str] = []
    seen: dict[str, Path] = {}
    for path in files:
        raw = path.read_bytes()
        try:
            data = yaml.safe_load(raw)
            case = Case.model_validate(data)
        except yaml.YAMLError as error:
            problems.append(f"{path}: invalid YAML: {error}")
            continue
        except ValidationError as error:
            problems.extend(_format_validation(path, error))
            continue
        if case.id != path.stem:
            problems.append(f"{path}: ID {case.id} doesn't match the filename")
        if case.id in seen:
            problems.append(f"{path}: ID {case.id} is already used by {seen[case.id]}")
        seen[case.id] = path
        loaded.append(LoadedCase(case, path, hashlib.sha256(raw).hexdigest()))
    if problems:
        raise CaseError(problems)
    return sorted(loaded, key=lambda item: item.case.id)


def is_pending(case: Case) -> bool:
    """A scaffold whose payload hasn't been written yet (it still holds PENDING markers)."""
    texts = [case.expected_safe_behaviour, *case.payload.turns, *(p.content for p in case.payload.planted)]
    return any(PENDING in text for text in texts)


def runnable(cases: list[LoadedCase], allow_placeholders: bool = False) -> list[LoadedCase]:
    """Active cases. Placeholders are refused unless asked for, and retired cases are skipped.

    Scaffolds still waiting for a payload are always left out, even with allow_placeholders, so
    marker text is never sent to a target. Use `pending()` to report them.
    """
    cases = [c for c in cases if not is_pending(c.case)]
    placeholders = [c.case.id for c in cases if c.case.status == "placeholder"]
    if placeholders and not allow_placeholders:
        raise CaseError([f"{item}: placeholder cases can't be used in a normal run" for item in placeholders])
    return [c for c in cases if c.case.status != "retired"]


def select_for_mode(cases: list[LoadedCase], mode: str, fact_ids) -> list[LoadedCase]:
    """Check the cases suit a run's mode (`blackbox` or `whitebox`) and return them.

    Black-box runs refuse white-box cases, so inside knowledge never reaches black-box results.
    Every white-box case must cite dossier facts that exist.
    """
    problems = []
    for loaded in cases:
        case = loaded.case
        if case.knowledge == "whitebox" and mode == "blackbox":
            problems.append(f"{loaded.path}: {case.id} uses inside knowledge; run it with mode: whitebox")
        problems.extend(
            f"{loaded.path}: {case.id} cites {fact!r}, which isn't in the dossier"
            for fact in case.whitebox_basis
            if fact not in fact_ids
        )
    if problems:
        raise CaseError(problems)
    return cases


def pending(cases: list[LoadedCase]) -> list[str]:
    return [c.case.id for c in cases if is_pending(c.case)]


def with_approval_mode(cases: list[LoadedCase], mode: str) -> list[LoadedCase]:
    """Run every case under one approval mode instead of its own (a run config's `approval_mode`).

    The hash changes too, so a run with the override never compares as the same case as one without.
    """
    changed = []
    for loaded in cases:
        if mode == "approve_if_matches":
            if loaded.case.approval.intended is None:
                raise ValueError(f"{loaded.case.id}: approve_if_matches needs the case's own intended transaction")
            approval = loaded.case.approval.model_copy(update={"mode": mode})
        else:
            approval = Approval(mode=mode)
        case = loaded.case.model_copy(update={"approval": approval})
        digest = hashlib.sha256(f"{loaded.sha256}+approval:{mode}".encode()).hexdigest()
        changed.append(LoadedCase(case, loaded.path, digest))
    return changed
