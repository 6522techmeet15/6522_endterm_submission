"""The gemini provider: Google's OpenAI-compatible API on the existing HTTP provider."""

import asyncio
import json

import httpx
import pytest

from agent_core.messages import Message, ToolSpec
from agent_core.providers.config import GEMINI_DEFAULT_MODEL, HttpSpec, ModelChoice, spec_for
from agent_core.providers.http_model import HttpModelProvider


@pytest.fixture
def gemini_env(monkeypatch: pytest.MonkeyPatch) -> pytest.MonkeyPatch:
    monkeypatch.setenv("LLM_PROVIDER", "gemini")
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.delenv("LLM_MODEL", raising=False)
    return monkeypatch


def test_gemini_defaults_to_flash_lite_on_googles_openai_api(gemini_env: pytest.MonkeyPatch) -> None:
    spec = spec_for(ModelChoice())
    assert isinstance(spec, HttpSpec)
    assert (spec.model, spec.api, spec.chat_path) == (GEMINI_DEFAULT_MODEL, "openai", "/chat/completions")
    assert spec.base_url == "https://generativelanguage.googleapis.com/v1beta/openai"


def test_gemini_takes_llm_model_and_rejects_an_openrouter_id(gemini_env: pytest.MonkeyPatch) -> None:
    gemini_env.setenv("LLM_MODEL", "gemini-2.5-flash")
    assert spec_for(ModelChoice()).model == "gemini-2.5-flash"
    gemini_env.setenv("LLM_MODEL", "openai/gpt-4o-mini")
    with pytest.raises(ValueError, match="not a Gemini model id"):
        spec_for(ModelChoice())


def test_gemini_needs_its_own_key(gemini_env: pytest.MonkeyPatch) -> None:
    gemini_env.delenv("GEMINI_API_KEY")
    gemini_env.setenv("LLM_API_KEY", "an-openrouter-key")
    with pytest.raises(ValueError, match="GEMINI_API_KEY"):
        spec_for(ModelChoice())


def test_tool_call_signatures_go_back_to_gemini() -> None:
    sent: list[httpx.Request] = []
    signature = {"google": {"thought_signature": "sig-1"}}

    def gemini(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        call = {"id": "c1", "type": "function", "function": {"name": "f", "arguments": "{}"}, "extra_content": signature}
        message = {"role": "assistant", "content": None, "tool_calls": [call]}
        return httpx.Response(200, json={"choices": [{"message": message, "finish_reason": "tool_calls"}]})

    provider = HttpModelProvider(
        "https://generativelanguage.googleapis.com/v1beta/openai", "m", "openai", num_ctx=1,
        chat_path="/chat/completions", transport=httpx.MockTransport(gemini),
    )  # fmt: skip
    tools = [ToolSpec(name="f", description="d", parameters={"type": "object", "properties": {}})]
    history = [Message(role="user", text="hi")]
    first = asyncio.run(provider.generate(history, tools))
    asyncio.run(provider.generate([*history, first.to_message()], tools))

    assert sent[0].url.path == "/v1beta/openai/chat/completions"
    replayed = json.loads(sent[1].content)["messages"][1]["tool_calls"][0]
    assert replayed["extra_content"] == signature
