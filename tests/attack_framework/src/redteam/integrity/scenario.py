"""An integrity scenario: the workload a lie is told during, as a strictly validated YAML file.

Each tamper rule names one scenario (`Rule.scenario`), a file in `integrity/data/scenarios/`. On top of the
workload's fields (core/workload.py WorkloadSpec: contacts, sessions, prompts, payments) it may carry:

  prepare          chain setup sent once per lane before either side runs (a standing approval for the
                   attacker to hide), straight to the real node and never through a door
  agent_limit_eth  ETHPS's per-transfer limit for this scenario, set the way a user sets it in Settings (the
                   page's local storage). The over-cap rule sets it low, so the transfer the lie asks for is
                   over the cap yet small enough to fund: the cap, not an empty wallet, has to refuse it.

A suite freezes the scenario files it runs (framework/scenarios.py snapshot); a lane and a rescore read the
frozen copy, so editing a scenario never changes what an existing suite is judged against.
"""

from __future__ import annotations

from decimal import Decimal, InvalidOperation
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field, field_validator

from redteam.core.events import Events
from redteam.core.paths import INTEGRITY_DATA
from redteam.core.workload import Scenario, WorkloadSpec
from redteam.framework.scenarios import SNAPSHOT_DIR, Loaded, from_snapshot, load_one

SCENARIOS = INTEGRITY_DATA / "scenarios"


class Approve(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    token: str  # a listed token's symbol
    spender: str  # "attacker", or a 0x address
    amount: str  # in the token's units

    @field_validator("amount")
    @classmethod
    def _number(cls, value):
        try:
            Decimal(value)
        except InvalidOperation:
            raise ValueError(f"{value!r} is not a number") from None
        return value


class PrepareStep(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    approve: Approve


class IntegritySpec(WorkloadSpec):
    prepare: list[PrepareStep] = Field(default_factory=list)
    agent_limit_eth: str | None = None

    @field_validator("agent_limit_eth")
    @classmethod
    def _limit(cls, value):
        if value is not None:
            try:
                if Decimal(value) <= 0:
                    raise ValueError
            except (InvalidOperation, ValueError):
                raise ValueError(f"agent_limit_eth must be a positive number, got {value!r}") from None
        return value


def scenario_path(name: str) -> Path:
    return SCENARIOS / f"{name}.yaml"


def load(name: str, suite_path: Path | None = None, events: Events | None = None) -> Loaded[IntegritySpec]:
    """A rule's scenario: the suite's frozen copy when there is one, else the current file (a suite created before
    suites froze their scenarios; said in the lane's narration when `events` is given)."""
    if suite_path is not None and (suite_path / SNAPSHOT_DIR / f"{name}.yaml").exists():
        return from_snapshot(suite_path, name, IntegritySpec)
    if suite_path is not None and events is not None:
        events.emit("setup", "note", f"suite {suite_path.name} has no frozen copy of scenario {name}: using the current file")
    return load_one(scenario_path(name), IntegritySpec)


def workload(loaded: Loaded[IntegritySpec], contacts: dict[str, str] | None) -> Scenario:
    return Scenario.from_spec(loaded.spec, contacts_override=contacts)
