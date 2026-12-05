"""Contract between the agent loop and model providers."""

from abc import ABC, abstractmethod
from pathlib import PurePath
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from agent_core.messages import HasParts, Message, ToolSpec, Usage
from agent_core.providers.egress import PrivateConnectionError

Company = Literal["local", "anthropic", "claude_app", "openai", "openrouter", "other"]


class ProviderInfo(BaseModel):
    runs_locally: bool
    data_leaves_machine: bool
    # Tokens the model server holds per request, when this app sets it (local servers). Local
    # servers drop text past it silently, so the agent warns when a call comes close.
    context_window: int | None = None
    # Who receives the data when it leaves the machine, so the page can say whose zero-data-retention
    # setting to turn on: "anthropic" (API key), "claude_app" (Claude app login through the CLI),
    # "openai", "openrouter", "other" (another hosted server) or "local". Never an account or URL.
    company: Company = "local"
    # How requests reach that company when it is not direct: "zkapi" = through the zkAPI client on this
    # machine (a short-lived key paid from a private deposit, not the user's own account).
    via: Literal["", "zkapi"] = ""


Lane = Literal["chat", "route", "judge"]


class GenerateParams(BaseModel):
    """Per-call settings. `None` means "use the provider's default"."""

    model_config = ConfigDict(extra="forbid")  # typos fail loudly instead of being ignored

    max_tokens: int | None = Field(default=None, gt=0)
    temperature: float | None = Field(default=None, ge=0)
    stop: list[str] = []
    tool_choice: Literal["auto", "none", "required"] = "auto"
    # Local models: False turns a reasoning model's thinking off for this call, True on; None
    # follows the provider (LOCAL_MODEL_THINK). Per call, so agents sharing one model can differ.
    think: bool | None = None
    # Hosted reasoning models: how hard to think, for this call; None follows the provider (LLM_EFFORT).
    # Per call, so chats on the same model can each keep their own (the page's model picker).
    effort: Literal["low", "medium", "high", "xhigh", "max"] | None = None
    # JSON Schema the reply must match. Providers that can enforce one natively do; the agent
    # validates the reply either way. Set by the agent for its output type, not by configs.
    response_schema: dict[str, Any] | None = None
    # Which kind of call this is: the chat's own calls (the answer and its tool rounds), the routing call that
    # picks skills, or the intent judge. A provider may send each to its own server (zkAPI with Tor, lanes.py).
    lane: Lane = "chat"


StopReason = Literal[
    "end_turn",  # model finished normally (also stop sequences)
    "tool_use",  # model wants tool results before continuing
    "max_tokens",  # cut off by the token limit
    "refusal",  # model or provider declined to answer (e.g. safety filter)
    "other",  # anything the adapter can't map to the above
]


class InnerStep(BaseModel):
    """A step inside one model call that the reply does not show, for the debug view: the model's
    reasoning, a call it made inside the provider (the claude CLI's own turns) and what it got back,
    or a note on what the agent or provider did about it."""

    kind: Literal["thought", "call", "result", "note"]
    text: str
    error: bool = False


class ModelResponse(HasParts):
    """One assistant turn. `parts` keep the model's order: reasoning, text and tool calls."""

    usage: Usage = Usage()
    stop_reason: StopReason  # each provider maps its own stop values onto these
    inner: list[InnerStep] = Field(default_factory=list)

    @model_validator(mode="after")
    def _validate_parts(self) -> "ModelResponse":
        self._check_parts("assistant")
        return self

    def to_message(self) -> Message:
        return Message(role="assistant", parts=list(self.parts), provider_state=self.provider_state)


#: Extensions Windows adds to a program found on PATH (PATHEXT); not part of its name.
WINDOWS_LAUNCHERS = frozenset({".cmd", ".bat", ".exe", ".com", ".ps1"})


def program_name(command: str) -> str:
    """The name a message shows for a command-line program: "claude", "codex" or "ollama", never the
    folder it was found in or the Windows launcher around it ("claude.cmd", "ollama.EXE")."""
    path = PurePath(command.replace("\\", "/"))
    return path.stem if path.suffix.lower() in WINDOWS_LAUNCHERS else path.name


class ProviderError(Exception):
    """Raised by providers for any failure talking to the model."""


class ModelKeyRefusedError(ProviderError):
    """The hosted model's provider refused the API key (HTTP 401): a wrong, revoked or out-of-credit key. Setup
    saves a key from the terminal without asking the provider, so a wrong one shows here first."""


class ModelServiceUnavailableError(ProviderError):
    """The model's service said it is briefly unavailable and to try again later, and it still was after the
    retries (the zkAPI client's `model_policy_unavailable`, #507). Nothing was paid or sent to the model."""


class ModelPrivateConnectionError(ProviderError, PrivateConnectionError):
    """The model was not asked: the proxy could not be used and the user did not allow a direct connection
    (#260). A ProviderError, so a local fallback model may still answer."""


class Provider(ABC):
    @abstractmethod
    def info(self) -> ProviderInfo: ...

    @abstractmethod
    async def generate(
        self,
        messages: list[Message],
        tools: list[ToolSpec],
        params: GenerateParams | None = None,
    ) -> ModelResponse:
        """One model call.

        `messages` may start with a role="system" message; adapters move it wherever their API
        expects it. The model name is set in the provider's constructor, not per call.
        A `ReasoningPart` sent back in `messages` may be dropped by providers that can't accept it.
        """

    async def prepare(self, system: str, tools: list[ToolSpec]) -> None:  # optional
        """Get ready for calls with this system prompt and these tools (an empty list: none offered), so
        the first one is not slower than the rest. A provider with nothing to get ready does nothing."""

    async def aclose(self) -> None:  # optional: a provider without resources has nothing to close
        """Release what the provider holds (HTTP clients, processes). Called once, at shutdown."""
