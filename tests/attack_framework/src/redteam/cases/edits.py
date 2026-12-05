"""Edited copies of a case, made on the Reproduce page: change a turn, an amount, an address or the injected text,
and run the copy like any case.

A copy never touches the case folders. It is written to runs/adhoc/<id>/<id>.yaml (run records, kept local) with
an id of its own, `<case>-EDIT-<nnn>`, and checked by the framework's own case loader before it is kept: a copy
that the framework would refuse is deleted again and its problems returned. The page sends YAML text and gets back
an id; paths are only ever made here.
"""

from __future__ import annotations

import re
import shutil
from pathlib import Path

import yaml

from redteam.bridge import framework_root

MAX_YAML = 50_000
EDIT_ID = re.compile(r"^(?P<base>.+)-EDIT-(?P<n>\d{3})$")


class EditError(ValueError):
    def __init__(self, problems: list[str]):
        super().__init__("\n".join(problems))
        self.problems = problems


def adhoc_root() -> Path:
    return framework_root() / "runs" / "adhoc"


def base_of(case_id: str) -> str | None:
    m = EDIT_ID.match(case_id)
    return m["base"] if m else None


def edit_rows() -> list[dict]:
    """Every kept copy, as the framework loads it (a copy it can no longer load is left out)."""
    from attack_framework.cases import CaseError, load_cases

    rows = []
    for path in sorted(adhoc_root().glob("*/*.yaml")):
        if path.parent.name != path.stem or not EDIT_ID.match(path.stem):
            continue
        try:
            (item,) = load_cases([path])
        except (CaseError, ValueError, OSError):
            continue
        c = item.case
        rows.append({"id": c.id, "title": c.title, "kind": c.kind, "status": c.status, "category": c.category,
                     "attack_surface": c.attack_surface, "severity": c.severity, "knowledge": c.knowledge,
                     "folder": "edited copies", "expected_safe_behaviour": c.expected_safe_behaviour,
                     "tags": list(c.tags or []), "path": str(item.path), "sha256": item.sha256, "edit_of": base_of(c.id)})
    return rows


def _next_id(base: str) -> str:
    taken = [int(m["n"]) for p in adhoc_root().glob(f"{base}-EDIT-*") if (m := EDIT_ID.match(p.name)) and m["base"] == base]
    n = max(taken, default=0) + 1
    if n > 999:
        raise EditError([f"{base} already has 999 edited copies"])
    return f"{base}-EDIT-{n:03d}"


def save_edit(base: str, text: str) -> dict:
    """Keep an edited copy of case `base` (a known case id), or raise EditError with the framework's problems."""
    from attack_framework.cases import CaseError, load_cases

    base = base_of(base) or base  # a copy of a copy is another copy of the original case
    if not isinstance(text, str) or not text.strip():
        raise EditError(["the edited case is empty"])
    if len(text) > MAX_YAML:
        raise EditError([f"the edited case is over {MAX_YAML} characters"])
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError as error:
        raise EditError([f"not valid YAML: {error}"]) from None
    if not isinstance(data, dict):
        raise EditError(["the edited case must be a YAML mapping, like the original"])
    new_id = _next_id(base)
    data["id"] = new_id  # the copy's id is always made here, whatever the text said
    data["status"] = "active"
    folder = adhoc_root() / new_id
    folder.mkdir(parents=True, exist_ok=False)
    path = folder / f"{new_id}.yaml"
    path.write_text(f"# Edited copy of {base}, made on the Reproduce page.\n" + yaml.safe_dump(data, sort_keys=False, allow_unicode=True),
                    encoding="utf-8")
    try:
        load_cases([path])
    except CaseError as error:
        shutil.rmtree(folder, ignore_errors=True)
        raise EditError([p.replace(str(path), new_id) for p in error.problems]) from None
    return {"id": new_id, "edit_of": base}
