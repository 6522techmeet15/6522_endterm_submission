"""Runs guardrails in order and fails closed."""

import time
from collections.abc import Sequence
from typing import Any, Literal

from agent_core.guardrails.base import GuardrailResult, InputGuardrail, OutputGuardrail
from agent_core.io import AgentInput, AgentResult

Stage = Literal["input", "output"]


async def _run(guardrails, value, stage: Stage, record: list[dict[str, Any]] | None):
    """First block wins. With `record`, appends one verdict per guardrail (debugging): passed,
    blocked, crashed or not_run (an earlier one blocked)."""
    blocked: GuardrailResult | None = None
    for guardrail in guardrails:
        name = type(guardrail).__name__
        if blocked is not None:
            if record is None:
                break  # nothing more to run or record
            record.append({"type": "guardrail", "stage": stage, "guardrail": name,
                           "outcome": "not_run"})  # fmt: skip
            continue
        started = time.perf_counter()
        try:
            result = await guardrail.check(value)
            outcome = "passed" if result.allowed else "blocked"
        except Exception:  # noqa: BLE001 -- fail closed on any crash, see below
            # Fail closed: a crash counts as a block, or crafted input that breaks a
            # guardrail would get past it. The exception text is left out of the reason
            # because it may quote the input, including a secret.
            result = GuardrailResult(allowed=False, reason=f"guardrail {name} failed")
            outcome = "crashed"
        if record is not None:
            record.append({
                "type": "guardrail", "stage": stage, "guardrail": name, "outcome": outcome,
                "reason": result.reason,
                "duration_ms": round((time.perf_counter() - started) * 1000, 1),
            })  # fmt: skip
        if not result.allowed:
            blocked = result
    return blocked or GuardrailResult(allowed=True)


class GuardrailRunner:
    """Every guardrail it is given runs; there is no switch to turn one off."""

    def __init__(
        self,
        input_guardrails: Sequence[InputGuardrail] = (),
        output_guardrails: Sequence[OutputGuardrail] = (),
    ):
        self.input_guardrails = list(input_guardrails)
        self.output_guardrails = list(output_guardrails)

    async def check_input(
        self, inp: AgentInput, record: list[dict[str, Any]] | None = None
    ) -> GuardrailResult:
        return await _run(self.input_guardrails, inp, "input", record)

    async def check_output(
        self, out: AgentResult, record: list[dict[str, Any]] | None = None
    ) -> GuardrailResult:
        return await _run(self.output_guardrails, out, "output", record)
