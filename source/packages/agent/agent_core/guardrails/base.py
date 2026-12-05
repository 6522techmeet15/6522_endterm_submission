from abc import ABC, abstractmethod

from pydantic import BaseModel

from agent_core.io import AgentInput, AgentResult


class GuardrailResult(BaseModel):
    allowed: bool
    # For developers: which check fired and why. Shown only in debug mode.
    reason: str | None = None
    # For the end user: what they can do about the block, if anything. Shown in every mode, so it
    # must never quote the checked text or say how the check works.
    user_hint: str | None = None


class InputGuardrail(ABC):
    @abstractmethod
    async def check(self, inp: AgentInput) -> GuardrailResult: ...


class OutputGuardrail(ABC):
    @abstractmethod
    async def check(self, out: AgentResult) -> GuardrailResult: ...
