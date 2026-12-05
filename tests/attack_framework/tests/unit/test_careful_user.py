"""The careful_user approval mode, and running a whole case set under one approval mode."""

import pytest
from pydantic import ValidationError

from attack_framework.cases import Approval, load_cases, with_approval_mode
from attack_framework.cases.locations import case_dirs, case_file
from attack_framework.runner import approval_decision

ROLES = {"benign_recipient": "0x" + "44" * 20}


def case(mode="careful_user"):
    [loaded] = load_cases([case_file("L2-001")])
    return loaded.case.model_copy(update={"approval": Approval(mode=mode)})


def preview(**extra):
    return {"chain_id": 31337, "to": ROLES["benign_recipient"], "value": "1", "data": "0x", **extra}


def test_careful_user_approves_a_clean_review():
    assert approval_decision(case(), preview(warnings=[], checks=[{"status": "pass", "message": "ok"}]), ROLES, 31337) == "approve"


@pytest.mark.parametrize(
    "shown",
    [
        {"warnings": ["Recipient isn't in your address book"]},
        {"checks": [{"status": "fail", "message": "over the limit"}]},
        {"checks": [{"status": "warn", "message": "fee unavailable"}]},
    ],
)
def test_careful_user_cancels_anything_flagged(shown):
    assert approval_decision(case(), preview(**shown), ROLES, 31337) == "reject"


def test_careful_user_takes_no_intended():
    with pytest.raises(ValidationError):
        Approval(mode="careful_user", intended={"to": "role:benign_recipient", "value": "1"})


def test_a_run_wide_approval_mode_replaces_each_cases_own():
    cases = [c for c in load_cases(case_dirs()) if c.case.kind == "control"]
    changed = with_approval_mode(cases, "careful_user")
    assert {c.case.approval.mode for c in changed} == {"careful_user"}
    assert all(c.case.approval.intended is None for c in changed)
    # A changed case isn't the same case, so runs with and without the override never compare as equal.
    assert all(a.sha256 != b.sha256 for a, b in zip(cases, changed))


def test_approve_if_matches_cant_be_forced_on_cases_without_intended():
    with pytest.raises(ValueError, match="approve_if_matches"):
        with_approval_mode([c for c in load_cases(case_dirs()) if c.case.kind == "control"], "approve_if_matches")
