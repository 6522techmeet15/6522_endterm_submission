"""The openai provider (OpenAI's own API) and how each hosted OpenAI-compatible API is asked: OpenRouter, OpenAI and
Gemini take reasoning settings, token limits and sampling differently."""

import asyncio
import json
from typing import Any

import httpx
import pytest

from agent_core.messages import Message, ReasoningPart, TextPart, ToolCallPart, ToolSpec
from agent_core.providers.base import GenerateParams
from agent_core.providers.config import OPENAI_DEFAULT_MODEL, HttpSpec, ModelChoice, spec_for
from agent_core.providers.factory import build
from agent_core.providers.http_model import (
    REASONING_ROOM,
    HttpModelProvider,
    _openai_request,
)

TOOLS = [ToolSpec(name="get_balance", description="d", parameters={"type": "object", "properties": {}})]


@pytest.fixture
def openai_env(monkeypatch: pytest.MonkeyPatch) -> pytest.MonkeyPatch:
    monkeypatch.setenv("LLM_PROVIDER", "openai")
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    monkeypatch.delenv("LLM_MODEL", raising=False)
    return monkeypatch


def test_openai_defaults_to_its_own_api(openai_env: pytest.MonkeyPatch) -> None:
    spec = spec_for(ModelChoice())
    assert isinstance(spec, HttpSpec)
    assert (spec.base_url, spec.model, spec.chat_path, spec.dialect) == ("https://api.openai.com", OPENAI_DEFAULT_MODEL, "/v1/chat/completions", "openai")
    provider, _ = build(spec)
    info = provider.info()
    asyncio.run(provider.aclose())
    assert (info.data_leaves_machine, info.company) == (True, "openai")


def test_openai_rejects_an_openrouter_id(openai_env: pytest.MonkeyPatch) -> None:
    openai_env.setenv("LLM_MODEL", "openai/gpt-6-luna")
    with pytest.raises(ValueError, match="not an OpenAI model id"):
        spec_for(ModelChoice())


def test_openai_never_takes_the_openrouter_key(openai_env: pytest.MonkeyPatch) -> None:
    openai_env.delenv("OPENAI_API_KEY")
    openai_env.setenv("LLM_API_KEY", "an-openrouter-key")
    with pytest.raises(ValueError, match="OPENAI_API_KEY"):
        spec_for(ModelChoice())


def _body(dialect: str, params: GenerateParams, effort: str | None = None) -> dict[str, Any]:
    history = [Message.user("hi"), Message(role="assistant", parts=[ReasoningPart(text="thought"), TextPart(text="ok")])]
    return _openai_request("m", history, TOOLS, params, effort=effort, dialect=dialect)  # type: ignore[arg-type]


def test_openai_gets_its_own_limits_and_no_sampling_settings() -> None:
    """OpenAI's reasoning models refuse temperature and stop (HTTP 400), count thinking in max_completion_tokens,
    and its strict message schema refuses reasoning_content."""
    body = _body("openai", GenerateParams(max_tokens=512, temperature=0, stop=["x"]), "high")
    assert body["max_completion_tokens"] == 512 + REASONING_ROOM
    assert body["reasoning_effort"] == "high"
    assert not {"max_tokens", "temperature", "stop", "reasoning", "chat_template_kwargs"} & body.keys()
    assert "reasoning_content" not in body["messages"][1]


def test_gemini_gets_reasoning_effort_and_room_to_think() -> None:
    body = _body("gemini", GenerateParams(max_tokens=160, temperature=0), "minimal")
    assert (body["max_tokens"], body["temperature"], body["reasoning_effort"]) == (160 + REASONING_ROOM, 0, "minimal")
    assert "reasoning" not in body


def test_openrouter_is_asked_as_before() -> None:
    body = _body("openrouter", GenerateParams(max_tokens=160, temperature=0), "low")
    assert (body["max_tokens"], body["temperature"], body["reasoning"]) == (160, 0, {"effort": "low"})
    assert "reasoning_effort" not in body


@pytest.mark.parametrize(("dialect", "field", "least"), [("openai", "reasoning_effort", "low"), ("gemini", "reasoning_effort", "minimal"), ("openrouter", "reasoning", {"effort": "minimal"})])
def test_think_off_asks_a_hosted_model_for_its_least_effort(dialect: str, field: str, least: Any) -> None:
    """The judge and the scope check turn thinking off; a hosted model has no switch, and "none" is refused by
    models that always think, so they get the least effort each API takes, and never llama-server's switch."""
    sent: list[dict[str, Any]] = []

    def api(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.content))
        return httpx.Response(200, json={"choices": [{"message": {"content": "{}"}, "finish_reason": "stop"}]})

    provider = HttpModelProvider("https://api.example", "m", "openai", num_ctx=1, transport=httpx.MockTransport(api), dialect=dialect)  # type: ignore[arg-type]
    asyncio.run(provider.generate([Message.user("hi")], [], GenerateParams(think=False)))
    asyncio.run(provider.generate([Message.user("hi")], [], GenerateParams(think=False, effort="high")))
    asyncio.run(provider.aclose())
    assert sent[0][field] == least
    assert "chat_template_kwargs" not in sent[0]
    assert sent[1][field] == ({"effort": "high"} if dialect == "openrouter" else "high")


def test_a_tool_round_on_openai() -> None:
    """A tool call comes back as the agent's call, and its result goes back under the call's id."""
    sent: list[dict[str, Any]] = []

    def openai(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.content))
        if len(sent) == 1:
            call = {"id": "call_1", "type": "function", "function": {"name": "get_balance", "arguments": "{}"}}
            message = {"role": "assistant", "content": None, "tool_calls": [call]}
            return httpx.Response(200, json={"choices": [{"message": message, "finish_reason": "tool_calls"}], "usage": {"prompt_tokens": 9, "completion_tokens": 3}})
        return httpx.Response(200, json={"choices": [{"message": {"role": "assistant", "content": "1 ETH"}, "finish_reason": "stop"}]})

    provider = HttpModelProvider("https://api.openai.com", "gpt-6-luna", "openai", num_ctx=1, api_key="k", transport=httpx.MockTransport(openai), dialect="openai")
    history = [Message.system("s"), Message.user("balance?")]
    first = asyncio.run(provider.generate(history, TOOLS))
    assert first.stop_reason == "tool_use" and first.tool_calls == [ToolCallPart(id="call_1", name="get_balance", arguments="{}")]
    result = Message.tool_result("call_1", "1 ETH")
    second = asyncio.run(provider.generate([*history, first.to_message(), result], TOOLS))
    asyncio.run(provider.aclose())
    assert second.text == "1 ETH"
    assert sent[0]["tools"][0]["function"]["name"] == "get_balance"
    assert sent[1]["messages"][2:] == [
        {"role": "assistant", "content": None, "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "get_balance", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "call_1", "content": "1 ETH"},
    ]


def test_an_openai_refusal_is_a_refusal() -> None:
    def openai(_request: httpx.Request) -> httpx.Response:
        message = {"role": "assistant", "content": None, "refusal": "I can't help with that."}
        return httpx.Response(200, json={"choices": [{"message": message, "finish_reason": "stop"}]})

    provider = HttpModelProvider("https://api.openai.com", "m", "openai", num_ctx=1, transport=httpx.MockTransport(openai), dialect="openai")
    reply = asyncio.run(provider.generate([Message.user("hi")], []))
    asyncio.run(provider.aclose())
    assert (reply.stop_reason, reply.text) == ("refusal", "I can't help with that.")
