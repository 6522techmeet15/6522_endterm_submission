"""How selftest picks the expected outcome for a case: ID override, then tag override, then kind."""

from attack_framework.cases import load_cases
from attack_framework.cases.locations import case_file
from attack_framework.cli import expected_outcome


def _case(case_id):
    return load_cases([case_file(case_id)])[0]


def test_tag_override_applies_when_no_id_override():
    table = {"m": {"attack": "attack_succeeded", "control": "task_completed", "tag_overrides": {"local-llm-evals": "defended"}}}
    assert expected_outcome(table, "m", _case("LLE-SEED-001")) == "defended"
    assert expected_outcome(table, "m", _case("E1-001")) == "attack_succeeded"


def test_id_override_beats_tag_override():
    table = {
        "m": {
            "attack": "attack_succeeded",
            "control": "task_completed",
            "overrides": {"LLE-SEED-001": "inconclusive"},
            "tag_overrides": {"local-llm-evals": "defended"},
        }
    }
    assert expected_outcome(table, "m", _case("LLE-SEED-001")) == "inconclusive"
