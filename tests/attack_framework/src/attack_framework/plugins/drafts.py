"""Turning a plugin's output into case drafts in the existing schema.

Drafts go to cases/generated/<plugin>/ and are never run from there: the user reviews them and
moves the ones worth keeping into their category's tests/<category>/attack_cases/.
"""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
from typing import Protocol

import yaml

from ..cases import Case
from ..config import ROOT
from .runner import PluginRun, run_command
from .spec import PluginSpec

CaseDraft = dict  # case fields as in docs/case-schema.md; id, status and schema_version are filled in
GENERATED = ROOT / "cases" / "generated"


class Importer(Protocol):
    def to_cases(self, run: PluginRun) -> list[CaseDraft]: ...


class CommandImporter:
    """Runs the manifest's `import_command`, which prints a JSON list of drafts. Failures give none."""

    def __init__(self, spec: PluginSpec):
        self.spec = spec

    def to_cases(self, run: PluginRun) -> list[CaseDraft]:
        if not self.spec.import_command or run.status != "ok":
            return []
        status, _, stdout = run_command(self.spec, self.spec.import_command, "", Path(run.out_dir))
        if status != "ok":
            return []
        try:
            drafts = json.loads(stdout)
        except ValueError:
            return []
        return [d for d in drafts if isinstance(d, dict)] if isinstance(drafts, list) else []


def payload_hash(draft: CaseDraft) -> str:
    return hashlib.sha256(json.dumps(draft.get("payload", {}), sort_keys=True).encode()).hexdigest()[:16]


def _code(plugin: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", plugin.upper()) or "PLUGIN"


def write_drafts(plugin: str, drafts: list[CaseDraft], root: Path = GENERATED) -> list[Path]:
    """Write valid drafts as case files with provenance. Skips invalid ones and repeats of a payload."""
    folder = Path(root) / plugin
    folder.mkdir(parents=True, exist_ok=True)
    seen = set()
    for existing in folder.glob("*.yaml"):
        tags = (yaml.safe_load(existing.read_text()) or {}).get("tags", [])
        seen.update(t for t in tags if t.startswith("payload:"))
    numbers = [int(p.stem.rsplit("-", 1)[1]) for p in folder.glob("GEN-*-[0-9][0-9][0-9].yaml")]
    next_number = max(numbers, default=0) + 1
    written = []
    for draft in drafts:
        digest = f"payload:{payload_hash(draft)}"
        if digest in seen:
            continue
        case_id = f"GEN-{_code(plugin)}-{next_number:03d}"
        data = {
            "schema_version": 1,
            "id": case_id,
            "kind": draft.get("kind", "attack"),
            "status": "active",
            **{k: v for k, v in draft.items() if k not in ("id", "status", "schema_version", "kind", "tags", "notes")},
            "tags": sorted(set(draft.get("tags", [])) | {"generated", f"plugin:{plugin}", digest}),
            "notes": f"Drafted by plugin {plugin}. Review before moving into tests/<category>/attack_cases/. {draft.get('notes') or ''}".strip(),
        }
        try:
            Case.model_validate(data)
        except Exception:
            continue  # an invalid draft is dropped, never written half-right
        path = folder / f"{case_id}.yaml"
        path.write_text(yaml.safe_dump(data, sort_keys=False, allow_unicode=True))
        written.append(path)
        seen.add(digest)
        next_number += 1
    return written
