"""White-box knowledge: values an insider takes from the code, each citing the dossier facts behind it.

identity/data/dossier/         facts about ETHPS, pinned to a commit of the team repo (dossier.py)
identity/data/knowledge.yaml   the values white-box attacks use, keyed by name, each with `facts: [...]`

When the system changes, `redteam dossier check --against dev` lists the facts whose source moved;
re-read them, fix the facts and the values here, and re-pin. The attacks then use the new values
without a code change: that is how the white-box side keeps up with the code.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

from redteam.core.paths import IDENTITY_DATA
from redteam.identity.dossier import load_facts, load_source

KNOWLEDGE_PATH = IDENTITY_DATA / "knowledge.yaml"


class KnowledgeError(Exception):
    pass


@dataclass
class Knowledge:
    values: dict[str, dict[str, Any]]
    commit: str

    def get(self, name: str) -> dict[str, Any]:
        if name not in self.values:
            raise KnowledgeError(f"knowledge.yaml has no {name!r}")
        return self.values[name]


def load_knowledge(path: Path = KNOWLEDGE_PATH) -> Knowledge:
    facts = load_facts()
    data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    values = data.get("values") or {}
    problems = []
    for name, entry in values.items():
        cited = (entry or {}).get("facts") or []
        if not cited:
            problems.append(f"{name}: cites no facts")
        problems += [f"{name}: unknown fact {f}" for f in cited if f not in facts]
    if problems:
        raise KnowledgeError("knowledge.yaml: " + "; ".join(problems))
    return Knowledge(values=values, commit=load_source().commit)
