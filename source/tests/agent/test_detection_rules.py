"""The shared detection rules (packages/contracts/detection/detection-rules.json) are checked when
they load, so a bad file stops the server at start. Written for the guardrail mutation run
(#106)."""

import json

import pytest
from pydantic import ValidationError

from llm_guardrails.detection_rules import RULES, RULES_FILE, DetectionRules, portable_pattern


def _rules(**changes) -> dict:
    """The committed rules file as a dict, with top-level keys replaced."""
    return {**json.loads(RULES_FILE.read_text(encoding="utf-8")), **changes}


def test_the_committed_file_loads():
    assert DetectionRules.model_validate(_rules()) == RULES


@pytest.mark.parametrize("pattern", ["[0-9]+", "[ \\t]{1,3}", "abc$"])
def test_portable_patterns_pass(pattern):
    assert portable_pattern(pattern) == pattern


@pytest.mark.parametrize("pattern", ["\\d+", "\\s", "(?i)abc", "a$b"])
def test_patterns_javascript_reads_differently_are_refused(pattern):
    with pytest.raises(ValueError) as caught:
        portable_pattern(pattern)
    assert str(caught.value) == (
        f"{pattern!r} is read differently by JavaScript and Python. Use explicit classes such as "
        "[0-9] or [ \\t], no inline flags, and '$' only at the end."
    )


def test_there_is_no_separator_rule_to_tune():
    # AU-002: keys and phrases are found by content, so the shared rules carry no list of separators.
    assert "privateKey" not in json.loads(RULES_FILE.read_text(encoding="utf-8"))


@pytest.mark.parametrize("lookalikes", [{}, {"ab": "a"}, {"\u0430": "ab"}])
def test_lookalikes_must_map_one_character_to_one(lookalikes):
    with pytest.raises(ValidationError) as caught:
        DetectionRules.model_validate(_rules(lookalikes=lookalikes))
    [error] = caught.value.errors()
    assert (
        error["msg"] == "Value error, lookalikes must map single characters to single characters."
    )


def test_numbers_must_be_numbers_not_strings():
    seed = {"minWords": "12", "minDistinct": 10}
    with pytest.raises(ValidationError):
        DetectionRules.model_validate(_rules(seedPhrase=seed))


def test_the_loaded_rules_cannot_be_changed():
    with pytest.raises(ValidationError):
        RULES.seed_phrase.min_words = 1


def test_public_hashes_must_name_a_field():
    with pytest.raises(ValidationError, match="at least one field"):
        DetectionRules.model_validate(_rules(publicHashes={"fields": [], "unprovenStatuses": []}))
