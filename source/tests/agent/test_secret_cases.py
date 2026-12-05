"""The shared secret cases (packages/contracts/detection/secret-cases.json, AU-002): the chat server's checker must
give each the same answer as the page's (tests/core/privacy/secret-cases.test.ts runs the same file)."""

import json
from pathlib import Path

import pytest

from llm_guardrails.secret_detection import _find_secret, redact_secrets

_FILE = Path(__file__).resolve().parents[2] / "packages" / "contracts" / "detection" / "secret-cases.json"
CASES = json.loads(_FILE.read_text(encoding="utf-8"))["cases"]
REASONS = {"seed_phrase": "possible seed phrase", "private_key": "possible private key", None: None}


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_the_server_agrees_with_the_page(case):
    assert _find_secret([case["text"]]) == REASONS[case["kind"]]
    # What is found is also what the provider gate removes.
    if case["kind"]:
        assert _find_secret([redact_secrets(case["text"])]) is None
    else:
        assert redact_secrets(case["text"]) == case["text"]
