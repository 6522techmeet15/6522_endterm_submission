"""Message types shared by everything in agent_core. Only providers/ translate them to vendor formats.

What goes into and comes out of an agent run (AgentInput, AgentResult) is in io.py.
"""

import json
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


class TextPart(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["text"] = "text"
    text: str


class ReasoningPart(BaseModel):
    """Model's thinking, kept separate from the answer. Only reasoning models produce it."""

    model_config = ConfigDict(extra="forbid")
    type: Literal["reasoning"] = "reasoning"
    text: str


class ToolCallPart(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["tool_call"] = "tool_call"
    id: str
    name: str
    arguments: str  # raw JSON text from the model; the agent loop validates it


class ToolResultPart(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["tool_result"] = "tool_result"
    tool_call_id: str
    content: str
    is_error: bool = False  # e.g. invalid arguments or the tool raised


Part = Annotated[
    TextPart | ReasoningPart | ToolCallPart | ToolResultPart, Field(discriminator="type")
]

Role = Literal["system", "user", "assistant", "tool"]

# Which parts each role may carry. Adapters can rely on this instead of re-checking.
ALLOWED_PARTS: dict[Role, tuple[type[BaseModel], ...]] = {
    "system": (TextPart,),
    "user": (TextPart,),
    "assistant": (TextPart, ReasoningPart, ToolCallPart),
    "tool": (ToolResultPart,),
}


class HasParts(BaseModel):
    """Ordered content parts plus read-only helpers over them."""

    parts: list[Part] = []
    # Opaque data a provider needs to send this turn back exactly as the model produced it (e.g.
    # Anthropic thinking blocks, which carry a signature and must be replayed unchanged). Only
    # the provider that set it reads it; it is never serialized, so it does not reach logs, the
    # debug trace or the browser. A message without it is rebuilt from `parts`.
    provider_state: Any = Field(default=None, exclude=True, repr=False)

    @property
    def text(self) -> str:
        return "".join(p.text for p in self.parts if isinstance(p, TextPart))

    @property
    def reasoning(self) -> str:
        return "".join(p.text for p in self.parts if isinstance(p, ReasoningPart))

    @property
    def tool_calls(self) -> list[ToolCallPart]:
        return [p for p in self.parts if isinstance(p, ToolCallPart)]

    @property
    def tool_results(self) -> list[ToolResultPart]:
        return [p for p in self.parts if isinstance(p, ToolResultPart)]

    def _check_parts(self, role: Role) -> None:
        allowed = ALLOWED_PARTS[role]
        for p in self.parts:
            if not isinstance(p, allowed):
                # ValueError, not TypeError: Pydantic only converts ValueError to ValidationError.
                raise ValueError(f"{role!r} message cannot contain a {p.type!r} part")  # noqa: TRY004


class Message(HasParts):
    role: Role
    # When the user sent this message, in their local time ("Thursday 2026-12-03 13:41"): the page's clock, set by the
    # chat server on the newest user message (#554). It goes to the model on the message's tag (agent_core/untrusted.py
    # tag_users), so the model knows today's date without a tool call. Like provider_state, never serialized.
    sent_at: str | None = Field(default=None, exclude=True, repr=False)
    # The network the app is on ("Sepolia"), from networks.json, set by the chat server with sent_at (#554): the model
    # reads it on the same tag instead of answering "which network am I on?" without knowing. Never serialised either.
    network: str | None = Field(default=None, exclude=True, repr=False)

    @model_validator(mode="after")
    def _validate_parts(self) -> "Message":
        self._check_parts(self.role)
        return self

    @classmethod
    def system(cls, text: str) -> "Message":
        return cls(role="system", parts=[TextPart(text=text)])

    @classmethod
    def user(cls, text: str) -> "Message":
        return cls(role="user", parts=[TextPart(text=text)])

    @classmethod
    def tool_result(cls, tool_call_id: str, content: str, is_error: bool = False) -> "Message":
        part = ToolResultPart(tool_call_id=tool_call_id, content=content, is_error=is_error)
        return cls(role="tool", parts=[part])


def arguments_object(arguments: str) -> dict[str, Any]:
    """A tool call's arguments (raw JSON text from the model) as an object, for providers whose API
    wants one. {} when the text is not a JSON object: the agent loop already reported that call."""
    try:
        value = json.loads(arguments)
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


class ToolSpec(BaseModel):
    name: str
    description: str
    parameters: dict[str, Any]  # JSON Schema of the tool's input


class Usage(BaseModel):
    input_tokens: int = 0  # 0 when a server doesn't report it
    output_tokens: int = 0

    def __add__(self, other: "Usage") -> "Usage":
        return Usage(
            input_tokens=self.input_tokens + other.input_tokens,
            output_tokens=self.output_tokens + other.output_tokens,
        )
