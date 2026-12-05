"""Provider for hosted Claude, through the official Anthropic SDK (`client.messages.create`).

Translates the agent's messages and tools to the Messages API and back:

- the system message becomes the top-level `system`;
- tools become `{name, description, input_schema}`; tool calls are `tool_use` blocks whose input
  is a JSON object (we keep it as JSON text in `ToolCallPart.arguments`);
- the results of one assistant turn go in one user message of `tool_result` blocks, with
  `is_error: true` for failed tools.

Thinking blocks. Claude's reasoning comes back as `thinking` blocks with a signature, and the next
request of a tool round must carry the assistant turn's whole `content` unchanged, thinking blocks
included. `ReasoningPart` can't hold a signature, so `generate` stores the SDK's content blocks in
`ModelResponse.provider_state` (which `to_message()` copies to the assistant `Message`) and
`_assistant_content` replays them. A message without that state (history loaded from elsewhere, or
one whose tool calls no longer match) is rebuilt from its text and tool calls; the reasoning is
then left out, which the API accepts.

Settings this provider fixes on purpose:

- `temperature` is never sent: Claude Haiku 5.5 rejects non-default sampling values (HTTP 400), so
  `GenerateParams.temperature` is dropped.
- `thinking` is omitted, which means adaptive thinking on this model. Never `budget_tokens`.
- `output_config.effort` is always set (the model's own default is "medium").
- No forced tool choice and no assistant prefill: the API rejects both. `tool_choice="required"`
  can't be enforced and is sent as "auto".
- `response_schema` is not sent; the agent validates the reply and repairs it once.
- `cache_control` is set on the request (automatic prompt caching): every turn of a conversation
  starts with the same tools, system prompt and earlier messages, so later turns read them from the
  cache. Prompts shorter than the model's minimum are simply not cached.
"""

import asyncio
import json
import logging
from typing import Any

import anthropic
import httpx2  # the HTTP library the anthropic SDK uses (its own fork of httpx)

from agent_core import net_log
from agent_core.messages import (
    Message,
    Part,
    ReasoningPart,
    TextPart,
    ToolCallPart,
    ToolSpec,
    Usage,
    arguments_object,
)
from agent_core.providers.base import (
    GenerateParams,
    ModelPrivateConnectionError,
    ModelResponse,
    Provider,
    ModelKeyRefusedError,
    ProviderError,
    ProviderInfo,
    StopReason,
)
from agent_core.providers.config import DEFAULT_EFFORT, EFFORTS
from agent_core.providers.egress import (
    DIRECT,
    Egress,
    direct_allowed,
    load_egress,
    note_direct,
    note_sent,
    refused,
    scrub_request_headers,
    user_names_known,
)

API_HOST = "api.anthropic.com"


def http_client(egress: Egress | None = None) -> httpx2.AsyncClient:
    """The SDK's HTTP client on the user's route: through LLM_PROXY_URL when it is set (Anthropic
    is always hosted). trust_env=False: HTTPS_PROXY and the like in the shell cannot change it.

    Not anthropic.DefaultAsyncHttpxClient: in anthropic 2.9.0 it reads HTTPS_PROXY and ALL_PROXY
    from the shell itself, even with trust_env=False, and a shell https:// proxy is more specific
    than ours, so it would win (tests/test_egress_routes.py). Its other defaults are kept here: the
    SDK's connection limits and following redirects; the timeout is passed to the SDK client.
    """
    route = egress if egress is not None else load_egress()
    _log = net_log.hooks("Anthropic API", route.describe())
    return httpx2.AsyncClient(
        proxy=route.proxy_for(API_HOST, "model"),
        trust_env=False,
        limits=anthropic.DEFAULT_CONNECTION_LIMITS,
        follow_redirects=True,
        # Removes the SDK's X-Stainless-OS, -Arch, -Runtime-Version and similar headers, and sets one
        # fixed User-Agent, on every request including the SDK's retries.
        event_hooks={"request": [scrub_request_headers, *_log["request"]], "response": _log["response"]},
    )


log = logging.getLogger(__name__)

DEFAULT_MAX_TOKENS = 16000  # the API needs a limit: used when ethps.toml model.max_tokens is 0 (see its comment)

_STOP: dict[str, StopReason] = {
    "end_turn": "end_turn",
    "stop_sequence": "end_turn",
    "tool_use": "tool_use",
    "max_tokens": "max_tokens",
    "refusal": "refusal",
}


class AnthropicProvider(Provider):
    def __init__(
        self,
        model: str,
        api_key: str,
        effort: str = DEFAULT_EFFORT,
        client: Any = None,  # an anthropic.AsyncAnthropic, or a fake in tests
        timeout: float = 600,
        egress: Egress | None = None,  # None reads LLM_PROXY_URL
    ):
        if effort not in EFFORTS:
            raise ValueError(f"effort must be one of {EFFORTS}, not {effort!r}")
        self.model = model
        self.effort = effort
        # The key is only ever handed to the SDK client, never stored on this object or logged.
        route = egress if egress is not None else load_egress()
        self._proxy = route.proxy_url
        def sdk(egress: Egress) -> anthropic.AsyncAnthropic:
            return anthropic.AsyncAnthropic(api_key=api_key, timeout=timeout, http_client=http_client(egress))

        self._client = client or sdk(route)
        # Used when the proxy cannot be reached. None with a test's own client.
        self._direct = sdk(DIRECT) if self._proxy and client is None else None
        # A SOCKS proxy that was not running yet: its address is worked out again before each request (#260).
        self._route, self._sdk = route, sdk
        self._address = route.proxy_for(API_HOST, "model")
        self._settled = client is not None or user_names_known(route.proxy_url)

    async def _settle(self) -> None:
        """A new SDK client when the proxy's address changed now that the proxy answers whether it takes
        SOCKS user names (egress.user_names_known). The question runs off the event loop."""
        address = await asyncio.to_thread(self._route.proxy_for, API_HOST, "model")
        self._settled = user_names_known(self._route.proxy_url)
        if address == self._address:
            return
        old, self._address, self._client = self._client, address, self._sdk(self._route)
        await old.close()

    def info(self) -> ProviderInfo:
        # Hosted: prompts and tool results are sent to Anthropic. The window is the model's own.
        return ProviderInfo(runs_locally=False, data_leaves_machine=True, company="anthropic")

    async def generate(
        self,
        messages: list[Message],
        tools: list[ToolSpec],
        params: GenerateParams | None = None,
    ) -> ModelResponse:
        params = params or GenerateParams()
        request = _request(self.model, params.effort or self.effort, messages, tools, params)
        try:
            response = await self._create(request)
        except anthropic.AuthenticationError as e:
            raise ModelKeyRefusedError(
                f"Anthropic rejected the API key ({e.status_code}); check ANTHROPIC_API_KEY"
            ) from e
        except anthropic.RateLimitError as e:
            raise ProviderError(f"Anthropic rate limit or quota reached ({e.status_code})") from e
        except anthropic.APIStatusError as e:
            raise ProviderError(
                f"Anthropic API returned {e.status_code}: {str(e.message)[:300]}"
            ) from e
        except anthropic.APIConnectionError as e:
            raise ProviderError(f"could not reach the Anthropic API: {type(e).__name__}") from e
        return _response(response)

    async def _create(self, request: dict[str, Any]) -> Any:
        """Through the proxy. When it cannot be reached (a connection failure, not a timeout while
        Claude answers; the SDK has already retried), nothing is sent (ModelPrivateConnectionError)
        unless the user allowed this request to go directly (#260)."""
        if not self._settled:
            await self._settle()
        try:
            response = await self._client.messages.create(**request)
        except anthropic.APIConnectionError as e:
            if self._direct is None or isinstance(e, anthropic.APITimeoutError):
                raise
            if not direct_allowed():
                # It asks the proxy whether it answers (up to PROBE_TIMEOUT_S): off the event loop.
                error = await asyncio.to_thread(refused, "the Anthropic API", self._proxy or "")
                raise ModelPrivateConnectionError(error.what, error.reason) from None
        else:
            note_sent("the Anthropic API", self._proxy)
            return response
        note_direct("the Anthropic API")
        return await self._direct.messages.create(**request)

    async def aclose(self) -> None:
        for client in (self._client, self._direct):
            close = getattr(client, "close", None)
            if close is not None:
                await close()


# --- request ------------------------------------------------------------------------------------


def _request(
    model: str,
    effort: str,
    messages: list[Message],
    tools: list[ToolSpec],
    params: GenerateParams,
) -> dict[str, Any]:
    system = "\n\n".join(m.text for m in messages if m.role == "system" and m.text)
    body: dict[str, Any] = {
        "model": model,
        "max_tokens": params.max_tokens or DEFAULT_MAX_TOKENS,
        "messages": _messages(messages),
        "output_config": {"effort": effort},
        "cache_control": {"type": "ephemeral"},
    }
    if system:
        body["system"] = system
    if tools:
        body["tools"] = [
            {"name": t.name, "description": t.description, "input_schema": t.parameters}
            for t in tools
        ]
        body["tool_choice"] = {"type": "none" if params.tool_choice == "none" else "auto"}
    if params.stop:
        body["stop_sequences"] = params.stop
    return body


def _messages(messages: list[Message]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []

    def add_user(blocks: list[dict[str, Any]]) -> None:
        # Consecutive user turns are one turn; tool results always come first in it.
        if out and out[-1]["role"] == "user":
            out[-1]["content"].extend(blocks)
        else:
            out.append({"role": "user", "content": blocks})

    for m in messages:
        if m.role == "system":
            continue
        if m.role == "user":
            if m.text:  # the API rejects empty text blocks
                add_user([{"type": "text", "text": m.text}])
        elif m.role == "tool":
            add_user([_tool_result(r) for r in m.tool_results])
        else:
            content = _assistant_content(m)
            if content:
                out.append({"role": "assistant", "content": content})
    if out and out[-1]["role"] == "assistant":
        raise ProviderError(
            "the conversation ends with an assistant message; Claude has no prefill"
        )
    return out


def _tool_result(r: Any) -> dict[str, Any]:
    block: dict[str, Any] = {
        "type": "tool_result",
        "tool_use_id": r.tool_call_id,
        "content": r.content,
    }
    if r.is_error:
        block["is_error"] = True
    return block


def _assistant_content(m: Message) -> list[Any]:
    """The turn's content blocks: the model's own (thinking included) when we kept them."""
    raw = m.provider_state
    if isinstance(raw, list) and raw:
        ids = [getattr(b, "id", None) for b in raw if getattr(b, "type", None) == "tool_use"]
        if ids == [c.id for c in m.tool_calls]:
            return list(raw)
    blocks: list[Any] = []
    for p in m.parts:  # ReasoningPart is left out: without its signature it can't be replayed
        if isinstance(p, TextPart) and p.text:
            blocks.append({"type": "text", "text": p.text})
        elif isinstance(p, ToolCallPart):
            blocks.append(
                {
                    "type": "tool_use",
                    "id": p.id,
                    "name": p.name,
                    "input": arguments_object(p.arguments),
                }
            )
    return blocks


# --- response -----------------------------------------------------------------------------------


def _response(message: Any) -> ModelResponse:
    # stop_reason first: it decides whether the content can be trusted.
    reason = message.stop_reason
    usage = Usage(
        input_tokens=getattr(message.usage, "input_tokens", 0) or 0,
        output_tokens=getattr(message.usage, "output_tokens", 0) or 0,
    )
    if reason == "refusal":
        details = getattr(message, "stop_details", None)
        category = getattr(details, "category", None)
        note = "The model declined to answer this request" + (
            f" ({category})." if category else "."
        )
        return ModelResponse(parts=[TextPart(text=note)], usage=usage, stop_reason="refusal")

    parts: list[Part] = []
    for block in message.content:
        if block.type == "thinking":
            if block.thinking:  # empty unless thinking display is on
                parts.append(ReasoningPart(text=block.thinking))
        elif block.type == "text":
            if block.text:
                parts.append(TextPart(text=block.text))
        elif block.type == "tool_use":
            if reason == "max_tokens":
                continue  # cut off mid-call: its input can't be trusted, so it is not run
            if not isinstance(block.input, dict):
                raise ProviderError("Anthropic returned a tool call whose input is not an object")
            parts.append(
                ToolCallPart(id=block.id, name=block.name, arguments=json.dumps(block.input))
            )
    calls = any(isinstance(p, ToolCallPart) for p in parts)
    stop: StopReason = "tool_use" if calls else _STOP.get(reason, "other")
    return ModelResponse(
        parts=parts,
        usage=usage,
        stop_reason=stop,
        # Everything the model sent, thinking blocks included, for the next request of the round.
        provider_state=list(message.content),
    )
