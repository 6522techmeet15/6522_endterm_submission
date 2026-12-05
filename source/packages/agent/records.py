"""Rules for the records the page keeps in this server's database: contacts and activity.

The page checks them with the same rules (apps/web/src/lib/records.ts); both read
packages/contracts/records/records.json at runtime. How many contacts and how long a name may be are
settings (ethps.toml [contacts]).

The file is checked when this module loads (types, ranges, unknown keys), so a bad value stops the
server at start instead of refusing rows later.
"""

import re
from pathlib import Path

from pydantic import BaseModel, ConfigDict, PositiveInt, field_validator
from pydantic.alias_generators import to_camel

from llm_guardrails.detection_rules import portable_pattern

RECORDS_FILE = Path(__file__).resolve().parents[1] / "contracts" / "records" / "records.json"

_IDENTIFIER = re.compile(r"[a-z0-9_]{1,40}")


class _Rules(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", strict=True, alias_generator=to_camel)


class ContactRules(_Rules):
    name_pattern: str
    reserved_names: tuple[str, ...]

    @field_validator("name_pattern")
    @classmethod
    def _portable(cls, value: str) -> str:
        return portable_pattern(value)


class ActivityTextLimits(BaseModel):
    """The most characters each text field may hold. Keys are the row's own field names."""

    model_config = ConfigDict(frozen=True, extra="forbid", strict=True)
    title: PositiveInt
    amount: PositiveInt
    asset: PositiveInt
    recipient_name: PositiveInt
    reason: PositiveInt
    created_at: PositiveInt


class ActivityRules(_Rules):
    kinds: tuple[str, ...]
    states: tuple[str, ...]
    max_text: ActivityTextLimits

    @field_validator("kinds", "states")
    @classmethod
    def _identifiers(cls, value: tuple[str, ...]) -> tuple[str, ...]:
        if not value or len(set(value)) != len(value) or not all(_IDENTIFIER.fullmatch(v) for v in value):
            # error-message-ok: developer-only; a bad rules file stops the server at start
            raise ValueError("kinds and states must be unique names in lower case, digits and _.")
        return value


class Records(_Rules):
    contact: ContactRules
    activity: ActivityRules


RECORDS = Records.model_validate_json(RECORDS_FILE.read_text(encoding="utf-8"))
