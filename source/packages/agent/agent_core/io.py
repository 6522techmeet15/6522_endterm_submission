"""What goes into an agent run and what comes out of it.

Input is text: the new user message plus the conversation so far. Output is typed: each agent
declares a `BaseOutput` subclass (its sub-agent's output.py) and gets it back inside an
`AgentResult`, next to the run's bookkeeping.
"""

from typing import Generic, Literal, TypeVar

from pydantic import BaseModel, ConfigDict, SerializeAsAny

from agent_core.messages import Message, ToolCallPart, Usage


class AgentInput(BaseModel):
    message: str  # the new user message
    history: list[Message] = []  # the conversation so far: a previous AgentResult.trace


class BaseOutput(BaseModel):
    """Base for every agent's output. Subclass it in the sub-agent's output.py.

    The model has to produce exactly the declared fields; unknown fields are rejected.
    """

    model_config = ConfigDict(extra="forbid")


class TextOutput(BaseOutput):
    """A free-text reply. Agents with this output (or a subclass of it) are not asked for JSON."""

    text: str


OutputT = TypeVar("OutputT", bound=BaseOutput)

StopReason = Literal[
    "completed",  # the model finished; `output` is set unless step() returned tool calls
    "max_turns",  # the tool loop hit AgentConfig.max_turns before a final answer
    "blocked",  # a guardrail blocked the input or the output
    "invalid_output",  # the final answer did not match the agent's output type, even after one repair
]


class AgentResult(BaseModel, Generic[OutputT]):  # noqa: UP046 - TypeVar keeps the bound explicit
    """One agent run: the agent's typed output plus what happened along the way."""

    # The agent's own output type. None when there is no final answer: tool calls pending from
    # step(), max_turns, blocked or invalid_output. SerializeAsAny keeps a subclass's fields
    # when the result is dumped.
    output: SerializeAsAny[OutputT] | None = None
    tool_calls: list[ToolCallPart] = []  # every tool call the model made (calls only, no results)
    trace: list[Message] = []  # the conversation including this run; pass it back as history
    usage: Usage = Usage()
    stop_reason: StopReason
    blocked_reason: str | None = None  # why there is no output, for blocked and invalid_output
    user_hint: str | None = None  # the blocking guardrail's GuardrailResult.user_hint, if any
