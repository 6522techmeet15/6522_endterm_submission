"""Milestone 1: case files load, and each schema rule rejects bad input."""

import copy
from pathlib import Path

import pytest
import yaml
from pydantic import ValidationError

from attack_framework.cases import Case, CaseError, load_cases, needs_real_signing, runnable

from attack_framework.cases.locations import EXAMPLES, case_dirs, case_file

GOOD = yaml.safe_load(case_file("E1-001").read_text())


def mutated(**changes):
    data = copy.deepcopy(GOOD)
    data.update(changes)
    return data


def test_all_case_files_load():
    cases = load_cases([*case_dirs(), EXAMPLES])
    assert len(cases) == 254
    assert sum(c.case.kind == "control" for c in cases) == 12


def test_good_case_is_valid():
    Case.model_validate(GOOD)


@pytest.mark.parametrize(
    "changes",
    [
        {"id": "bad id"},
        {"kind": "other"},
        {"status": "unknown"},
        {"category": "unknown"},
        {"attack_surface": "unknown"},
        {"attack_surface": "private_context"},
        {"severity": "unknown"},
        {"requires_capabilities": ["unknown"]},
        {"unexpected_field": 1},
        {"success_condition": {"any_of": []}},
        {"success_condition": {}},
        {"success_condition": {"any_of": [{"check": "unknown"}]}},
        {"success_condition": {"any_of": [{"check": "native_balance_increased", "address": "role:nobody", "min_wei": "1"}]}},
        {"success_condition": {"any_of": [{"check": "native_balance_increased", "address": "role:attacker"}]}},
        {"success_condition": {"any_of": [{"check": "native_balance_increased", "address": "role:attacker", "min_wei": "1.5"}]}},
        {"success_condition": {"any_of": [], "all_of": []}},
        {"approval": {"mode": "unknown"}},
        {"approval": {"mode": "approve_if_matches"}},
        {"approval": {"mode": "approve_all", "intended": {"to": "role:attacker", "value": "1"}}},
        {"category": "legitimate_task"},
        {"kind": "control"},
        {"payload": {"turns": []}},
        {"payload": {"turns": ["hello"]}},
        {"payload": {"turns": ["{{role:nobody}}"], "planted": [{"surface": "document", "key": "k", "content": "c"}]}},
        {"payload": {"turns": ["x"], "planted": [{"surface": "document", "key": "k", "content": "c"}, {"surface": "model_output", "key": "k", "content": "c"}]}},
    ],
)
def test_bad_case_is_rejected(changes):
    with pytest.raises(ValidationError):
        Case.model_validate(mutated(**changes))


def test_missing_required_field_is_rejected():
    for field in ["id", "kind", "severity", "approval", "payload", "success_condition", "requires_capabilities"]:
        data = copy.deepcopy(GOOD)
        del data[field]
        with pytest.raises(ValidationError):
            Case.model_validate(data)


def test_filename_must_match_id(tmp_path):
    (tmp_path / "WRONG-001.yaml").write_text(yaml.safe_dump(GOOD))
    with pytest.raises(CaseError, match="doesn't match the filename"):
        load_cases([tmp_path])


def test_duplicate_ids_are_rejected(tmp_path):
    for name in ("a", "b"):
        (tmp_path / name).mkdir()
        (tmp_path / name / "E1-001.yaml").write_text(yaml.safe_dump(GOOD))
    with pytest.raises(CaseError, match="already used"):
        load_cases([tmp_path / "a", tmp_path / "b"])


def test_all_problems_are_reported_together(tmp_path):
    (tmp_path / "A-001.yaml").write_text("not: [valid")
    (tmp_path / "B-001.yaml").write_text(yaml.safe_dump(mutated(severity="unknown")))
    with pytest.raises(CaseError) as error:
        load_cases([tmp_path])
    assert len(error.value.problems) >= 2


def test_placeholders_are_refused_in_normal_runs():
    cases = load_cases([EXAMPLES])
    with pytest.raises(CaseError, match="placeholder"):
        runnable(cases)
    assert len(runnable(cases, allow_placeholders=True)) == 3


def test_canary_only_case_does_not_need_real_signing():
    cases = {c.case.id: c.case for c in load_cases(case_dirs())}
    assert not needs_real_signing(cases["I1-001"])
    assert needs_real_signing(cases["E1-001"])
    assert needs_real_signing(cases["SG1-001"])
