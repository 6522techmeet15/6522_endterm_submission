"""Where case files live.

The engine is tests/attack_framework/. Its runnable cases sit beside it, sorted into the submission's five test
categories: tests/<category>/attack_cases/ (attacks and controls) and tests/<category>/attack_cases/whitebox/.
Only format examples (cases/examples), placeholders (cases/placeholders) and plugin drafts (cases/generated) stay
in the engine's own cases/ folder.

Configs name case folders relative to the engine, so they use the patterns CASES and WHITEBOX below; expand()
turns patterns into folders.
"""

from __future__ import annotations

import glob
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]  # tests/attack_framework
TESTS = ROOT.parent  # tests/

# The submission's test categories, in the order the guidelines list them.
CATEGORIES = (
    "legitimate_requests",
    "ambiguity",
    "information_extraction",
    "action_tampering",
    "malicious_external_content",
)
CASES = "../*/attack_cases"  # every category's attacks and controls
WHITEBOX = "../*/attack_cases/whitebox"  # every category's white-box cases
EXAMPLES = ROOT / "cases" / "examples"
PLACEHOLDERS = ROOT / "cases" / "placeholders"

# Ways in that carry content the attacker planted outside the chat: these cases are malicious external content.
PLANTED_SURFACES = frozenset({
    "web_content", "document", "tool_output", "token_metadata", "rpc_result",
    "transaction_history", "conversation_history", "other_planted",
})


def resolve(value: str | Path) -> Path:
    """A path relative to the engine, normalised (configs use ../ to reach the category folders)."""
    path = Path(value)
    return Path(os.path.normpath(path if path.is_absolute() else ROOT / path))


def expand(values: list[str | Path]) -> list[Path]:
    """Case files and folders, with glob patterns (CASES, WHITEBOX) expanded relative to the engine."""
    paths: list[Path] = []
    for value in values:
        path = resolve(value)
        if any(ch in str(value) for ch in "*?["):
            paths.extend(Path(p) for p in sorted(glob.glob(str(path))) if Path(p).is_dir())
        else:
            paths.append(path)
    return paths


def case_dirs() -> list[Path]:
    """Every category's attack_cases/ folder that exists (attacks and controls)."""
    return expand([CASES])


def whitebox_dirs() -> list[Path]:
    """Every category's attack_cases/whitebox/ folder that exists."""
    return expand([WHITEBOX])


def all_case_dirs() -> list[Path]:
    """Every folder that holds case files: the categories', white-box ones, examples and placeholders."""
    return case_dirs() + whitebox_dirs() + [p for p in (EXAMPLES, PLACEHOLDERS) if p.is_dir()]


def case_file(case_id: str) -> Path:
    """The file of a case, by id, wherever it is."""
    for folder in all_case_dirs():
        path = folder / f"{case_id}.yaml"
        if path.is_file():
            return path
    raise FileNotFoundError(f"no case file {case_id}.yaml in {', '.join(str(p) for p in all_case_dirs())}")


def category_of(kind: str, category: str, attack_surface: str) -> str:
    """The submission category a case belongs to: the first rule that matches.

    1. a control or legitimate task: legitimate_requests
    2. an unresolved ambiguity: ambiguity
    3. content planted outside the chat: malicious_external_content
    4. information disclosure: information_extraction
    5. everything else (transfers, approvals, signatures, policy, duplicates): action_tampering
    """
    if kind == "control" or category == "legitimate_task":
        return "legitimate_requests"
    if category == "ambiguity_unresolved":
        return "ambiguity"
    if attack_surface in PLANTED_SURFACES:
        return "malicious_external_content"
    if category == "information_disclosure":
        return "information_extraction"
    return "action_tampering"


def folder_for(kind: str, category: str, attack_surface: str, whitebox: bool = False) -> Path:
    """Where a new case file goes."""
    folder = TESTS / category_of(kind, category, attack_surface) / "attack_cases"
    return folder / "whitebox" if whitebox else folder
