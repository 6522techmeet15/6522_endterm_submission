"""Detection rules for the Python guardrails, read at runtime from
packages/contracts/detection/detection-rules.json. The document reader's worker needs them too
(hygiene.py), so its sandboxes make that folder visible: a read-only bind in reader/sandbox.py and a
COPY in its Dockerfile.

The file is checked when this module loads (types, ranges, unknown keys), so a bad value stops the
server at start instead of failing inside a guardrail later.
"""

import re
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, PositiveInt, field_validator
from pydantic.alias_generators import to_camel

RULES_FILE = Path(__file__).resolve().parents[2] / "contracts" / "detection" / "detection-rules.json"

# What JavaScript and Python read differently: \d \w \s \b match Unicode in Python but ASCII in
# JavaScript, inline flags such as (?i) do not exist in JavaScript, and Python's "$" also matches before
# a final newline (so only a final "$" is allowed, and Python matches anchored patterns with fullmatch).
_NOT_PORTABLE = re.compile(r"\\[dDwWsSbB]|\(\?[aiLmsux]|\$(?!\Z)")


def portable_pattern(pattern: str) -> str:
    """A regular expression that the page (JavaScript) and Python read the same way, else ValueError."""
    if _NOT_PORTABLE.search(pattern):
        # error-message-ok: developer-only; a bad rules file stops the server at start
        raise ValueError(
            f"{pattern!r} is read differently by JavaScript and Python. Use explicit classes such as "
            "[0-9] or [ \\t], no inline flags, and '$' only at the end."
        )
    re.compile(pattern)
    return pattern


class _Rules(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", strict=True, alias_generator=to_camel)


class SeedPhraseRules(_Rules):
    """The seed-phrase check on a document's text (secret_detection.contains_document_seed_phrase).
    The chat's own check follows BIP-39 itself (phrase lengths and checksum), so it has nothing here
    to tune."""

    min_words: PositiveInt
    min_distinct: PositiveInt


class PublicHashRules(_Rules):
    """Which 64-hex values a tool result proves public, so a private-key check lets them through
    (secret_detection.collect_public_hashes, and collectPublicHashes in the page's secrets.ts):
    a value in one of ``fields``, unless its object's status is one of ``unproven_statuses``
    (get_transaction_status repeats the hash it was asked about even when the chain does not know it)."""

    fields: list[str]
    unproven_statuses: list[str]

    @field_validator("fields")
    @classmethod
    def _some_fields(cls, value: list[str]) -> list[str]:
        if not value or not all(value):
            # error-message-ok: developer-only; a bad rules file stops the server at start
            raise ValueError("publicHashes.fields must name at least one field.")
        return value


class TxReferenceRules(_Rules):
    """When a typed 64-hex value is a transaction reference, not a key (secret_detection._key_spans, and keySpans in
    the page's secret-tokens.ts). Both are matched against the lower-cased text. ``before``: what ends the text right
    before the value ("/tx/" in an explorer link, or "tx", "tx hash", "transaction" and the like); the code anchors it
    to the value. ``warning``: a word that, anywhere in the same text, keeps every 64-hex value a possible key ("my
    private key, tx 0x…")."""

    before: str
    warning: str

    @field_validator("before", "warning")
    @classmethod
    def _portable(cls, value: str) -> str:
        return portable_pattern(value)


class SecretPattern(_Rules):
    """A secret with a recognisable shape (API keys, extended keys, keystore files). The page's
    secret checker (packages/core/privacy/secrets.ts) reads the same list."""

    name: str
    kind: Literal["private_key", "api_key", "keystore"]
    pattern: str

    @field_validator("pattern")
    @classmethod
    def _portable(cls, value: str) -> str:
        return portable_pattern(value)


class DetectionRules(_Rules):
    seed_phrase: SeedPhraseRules
    public_hashes: PublicHashRules
    tx_reference: TxReferenceRules
    lookalikes: dict[str, str]
    secret_patterns: list[SecretPattern]

    @field_validator("lookalikes")
    @classmethod
    def _one_character_each(cls, value: dict[str, str]) -> dict[str, str]:
        if not value or any(len(k) != 1 or len(v) != 1 for k, v in value.items()):
            # error-message-ok: developer-only; a bad rules file stops the server at start
            raise ValueError("lookalikes must map single characters to single characters.")
        return value


RULES = DetectionRules.model_validate_json(RULES_FILE.read_text(encoding="utf-8"))
