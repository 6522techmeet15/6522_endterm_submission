"""Keeping a call inside a local model's context window.

A local model server (Ollama, llama-server) holds a fixed number of tokens per request, which this app sets
(model.local.ctx_size, reported as ProviderInfo.context_window), and silently drops whatever does not fit.
Hosted providers report no window, and the agent never uses this module for them.

Sizes are estimated from character counts, not a tokenizer: the local model's own tokenizer is not at hand,
and the agent only needs to know whether a call fits. Measured on 2026-11-28 with the tokenizers of Qwen 2.5,
Llama 3 and SmolLM2, on the wallet assistant's prompts, tool definitions and the red-team chats
(tests/malicious_external_content/live): instructions 4.2 to 4.5 characters per token, tool definitions 3.7 to 4.0, chat
2.1 to 3.1 on average (hex addresses and hashes pack poorly: a part made of little else can be near 1).
With the rates below, the wallet assistant's skill sets came out 2 to 12% above Qwen 2.5's and SmolLM2's
counts: estimates err on the high side, so a call that "fits" does. A model whose tokenizer packs text less
tightly needs lower rates.
"""

import json
import math
from collections.abc import Sequence
from dataclasses import dataclass

from agent_core.messages import Message, TextPart, ToolCallPart, ToolResultPart, ToolSpec
from agent_core.providers.base import ProviderError

INSTRUCTION_CHARS_PER_TOKEN = 3.8  # the system prompt and the tool definitions
CHAT_CHARS_PER_TOKEN = 2.0  # the conversation: user words, tool arguments and results
MESSAGE_CHARS = 64  # per message: the role, and the tags and markers added before sending (agent_core/untrusted.py)
REPLY_TOKENS = 1024  # kept free for the answer when no max_tokens is set


def _chars(message: Message) -> int:
    total = MESSAGE_CHARS
    for part in message.parts:
        if isinstance(part, TextPart):
            total += len(part.text)
        elif isinstance(part, ToolCallPart):
            total += len(part.name) + len(part.arguments)
        elif isinstance(part, ToolResultPart):
            total += len(part.content)
    return total


class ContextWindowError(ProviderError):
    """A call that would not fit the local model's window even with the oldest turns left out, so it was not
    sent: a local model server would drop part of it without saying so (Ollama keeps about half the window)
    and the model would answer from a cut-off prompt. Sizes only, never the text."""

    def __init__(self, needed: int, window: int):
        super().__init__(f"the request needs about {needed} tokens; the local model's window holds {window}")
        self.needed = needed
        self.window = window


@dataclass(frozen=True)
class Window:
    """A local model's context window: `tokens` in all, `reply_tokens` of them kept free for the answer."""

    tokens: int
    reply_tokens: int = REPLY_TOKENS

    @property
    def budget(self) -> int:
        """Tokens the request itself may use."""
        return self.tokens - self.reply_tokens

    def instruction_tokens(self, system: str, specs: Sequence[ToolSpec]) -> int:
        tools = sum(len(json.dumps(s.model_dump(mode="json"))) for s in specs)
        return math.ceil((len(system) + tools) / INSTRUCTION_CHARS_PER_TOKEN)

    def chat_tokens(self, messages: Sequence[Message]) -> int:
        return math.ceil(sum(_chars(m) for m in messages) / CHAT_CHARS_PER_TOKEN)

    def tokens_for(self, system: str, specs: Sequence[ToolSpec], messages: Sequence[Message]) -> int:
        return self.instruction_tokens(system, specs) + self.chat_tokens(messages)

    def fits(self, system: str, specs: Sequence[ToolSpec], messages: Sequence[Message]) -> bool:
        return self.tokens_for(system, specs, messages) <= self.budget

    def trim(
        self, system: str, specs: Sequence[ToolSpec], messages: Sequence[Message], keep: int
    ) -> tuple[list[Message], int]:
        """`messages` with their oldest whole turns left out until the call fits, and how many turns were
        left out. A turn starts at a user message, so a tool call always stays with its result. The last
        `keep` messages (the current request) always stay, even when they alone do not fit."""
        room = self.budget - self.instruction_tokens(system, specs)
        start = max(len(messages) - keep, 0)
        # Where each earlier turn starts; the first one may begin before any user message.
        turns = [0, *(i for i in range(1, start) if messages[i].role == "user")] if start else []
        for dropped, cut in enumerate(turns):
            kept = list(messages[cut:])
            if self.chat_tokens(kept) <= room:
                return kept, dropped
        return list(messages[start:]), len(turns)
