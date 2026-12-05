"""The provider gate (AU-002): no key, seed phrase or API key leaves for a model, whichever caller sends it.

Every provider the server uses comes from ProviderPool, which wraps each one in SecretGate. The gate redacts, in
every message of every model call (the chat model with its routing call, the intent judge, and any call added
later), what the secret checks look for (secret_detection.redact_secrets): in text, reasoning, tool-call
arguments and tool results, documents included. Bare 64-hex keys are looked for only in the user's own words
(secret_detection.py says why, #524): tool results and what the model wrote keep their transaction hashes, ids and
delegation values, except in a document that also says "key", "private", "seed" or the like (a wallet backup). In the user's words, hashes that tool results reported in a hash field, in this turn or an earlier
one, are public and kept (public_hashes).

The input guardrail still blocks a request holding a secret, with words for the user; the gate is what makes
"nothing secret reaches a provider" a property of the boundary rather than of each caller.
"""

from __future__ import annotations

import json
from typing import Any

from agent_core.messages import (
    Message,
    ReasoningPart,
    TextPart,
    ToolCallPart,
    ToolResultPart,
    ToolSpec,
)
from agent_core.providers.base import GenerateParams, ModelResponse, Provider, ProviderInfo
from llm_guardrails.secret_detection import public_hashes, redact_secrets


def _redact_json(value: Any) -> Any:
    if isinstance(value, str):
        return redact_secrets(value, keys=False)
    if isinstance(value, list):
        return [_redact_json(v) for v in value]
    if isinstance(value, dict):
        return {k: _redact_json(v) for k, v in value.items()}
    return value


def _redact_payload(text: str) -> str:
    """A tool result or tool-call arguments: JSON stays valid JSON (each string redacted on its own); any other text
    is redacted as text. Seed phrases and shaped secrets, and 64-hex only in a document that names a key (see the
    module doc)."""
    try:
        value = json.loads(text)
    except ValueError:
        return redact_secrets(text, keys=False)
    if not isinstance(value, (dict, list, str)):
        return text
    redacted = _redact_json(value)
    return text if redacted == value else json.dumps(redacted, ensure_ascii=False)


def redact_messages(messages: list[Message]) -> list[Message]:
    """The messages with every secret redacted; a message with nothing to redact is passed on as it was (with its
    provider_state, which a provider may need to replay its own turn)."""
    known = public_hashes(messages)
    out: list[Message] = []
    for message in messages:
        parts = []
        # The user's own words (and the app's system prompt) get every check; what the model wrote does not get the
        # bare 64-hex one.
        keys = message.role != "assistant"
        for part in message.parts:
            if isinstance(part, (TextPart, ReasoningPart)):
                parts.append(part.model_copy(update={"text": redact_secrets(part.text, known, keys=keys)}))
            elif isinstance(part, ToolCallPart):
                parts.append(part.model_copy(update={"arguments": _redact_payload(part.arguments)}))
            elif isinstance(part, ToolResultPart):
                parts.append(part.model_copy(update={"content": _redact_payload(part.content)}))
            else:
                parts.append(part)
        same = all(a == b for a, b in zip(parts, message.parts, strict=True))
        out.append(
            message if same else message.model_copy(update={"parts": parts, "provider_state": None})
        )
    return out


class SecretGate(Provider):
    """A provider whose every call has its secrets redacted first (see the module docstring)."""

    def __init__(self, inner: Provider) -> None:
        self.inner = inner

    def info(self) -> ProviderInfo:
        return self.inner.info()

    async def generate(
        self, messages: list[Message], tools: list[ToolSpec], params: GenerateParams | None = None
    ) -> ModelResponse:
        return await self.inner.generate(redact_messages(messages), tools, params)

    async def prepare(self, system: str, tools: list[ToolSpec]) -> None:
        # Passed on as it is: the app's own system prompt and tool list, with no user text in them.
        await self.inner.prepare(system, tools)

    async def aclose(self) -> None:
        await self.inner.aclose()


def gated(provider: Provider) -> Provider:
    """The provider behind the gate (once: a gated provider is returned as it is)."""
    return provider if isinstance(provider, SecretGate) else SecretGate(provider)


def ungated(provider: Provider) -> Provider:
    """The provider the gate wraps, for code that needs its own type (model_picker.warm loads an Ollama model)."""
    return provider.inner if isinstance(provider, SecretGate) else provider
