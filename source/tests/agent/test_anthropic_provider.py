"""The anthropic provider: config, message translation, thinking replay, errors. No network."""

import json

import anthropic
import httpx
import pytest
from anthropic.types import Message as ApiMessage

from agent_core.messages import Message, ReasoningPart, TextPart, ToolCallPart, ToolSpec
from agent_core.providers.anthropic_llm import AnthropicProvider
from agent_core.providers.base import GenerateParams, ProviderError
from agent_core.providers.config import AnthropicSpec, ModelChoice, spec_for
from agent_core.providers.factory import provider_for

KEY = "sk-ant-test-not-real"
SPEC = ToolSpec(
    name="get_balance",
    description="Balance of an address",
    parameters={"type": "object", "properties": {"address": {"type": "string"}}},
)


def api_message(content: list[dict], stop_reason: str = "end_turn", **extra) -> ApiMessage:
    return ApiMessage.model_validate({
        "id": "msg_1", "type": "message", "role": "assistant", "model": "claude-haiku-5-5",
        "content": content, "stop_reason": stop_reason, "stop_sequence": None,
        "usage": {"input_tokens": 10, "output_tokens": 5}, **extra,
    })  # fmt: skip


class FakeClient:
    """Stands in for anthropic.AsyncAnthropic: records requests, replays replies or raises."""

    def __init__(self, *replies):
        self.replies = list(replies)
        self.requests: list[dict] = []
        self.messages = self

    async def create(self, **kwargs):
        self.requests.append(kwargs)
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply


def provider(*replies, effort="low") -> tuple[AnthropicProvider, FakeClient]:
    client = FakeClient(*replies)
    return AnthropicProvider("claude-haiku-5-5", KEY, effort, client=client), client


def status_error(cls, status: int):
    request = httpx.Request("POST", "https://api.anthropic.com/v1/messages")
    return cls("boom", response=httpx.Response(status, request=request), body=None)


THINKING = {"type": "thinking", "thinking": "I should check the balance.", "signature": "sig123"}
TOOL_USE = {"type": "tool_use", "id": "toolu_1", "name": "get_balance", "input": {"address": "0xA"}}

# --- config -------------------------------------------------------------------------------------


@pytest.fixture
def env(monkeypatch):
    for name in ("LLM_MODEL", "LLM_EFFORT", "LLM_API_KEY", "ANTHROPIC_API_KEY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("LLM_PROVIDER", "anthropic")
    return monkeypatch


def test_config_defaults(env):
    env.setenv("ANTHROPIC_API_KEY", KEY)
    config = spec_for(ModelChoice())
    assert isinstance(config, AnthropicSpec)
    assert (config.model, config.effort) == ("claude-haiku-5-5", "low")
    assert KEY not in repr(config)  # the key never shows up in logs of the config


def test_config_overrides(env):
    env.setenv("ANTHROPIC_API_KEY", KEY)
    env.setenv("LLM_MODEL", "claude-sonnet-5-5")
    env.setenv("LLM_EFFORT", "XHigh")
    config = spec_for(ModelChoice())
    assert (config.model, config.effort) == ("claude-sonnet-5-5", "xhigh")


def test_config_missing_key_is_an_error(env):
    with pytest.raises(ValueError, match="ANTHROPIC_API_KEY"):
        spec_for(ModelChoice())


def test_config_does_not_borrow_the_openrouter_key(env):
    env.setenv("LLM_API_KEY", "openrouter-key")
    with pytest.raises(ValueError, match="ANTHROPIC_API_KEY"):
        spec_for(ModelChoice())


def test_config_rejects_bad_effort_and_openrouter_model_id(env):
    env.setenv("ANTHROPIC_API_KEY", KEY)
    env.setenv("LLM_EFFORT", "extreme")
    with pytest.raises(ValueError, match="LLM_EFFORT"):
        spec_for(ModelChoice())
    env.setenv("LLM_EFFORT", "low")
    env.setenv("LLM_MODEL", "openai/gpt-4o-mini")
    with pytest.raises(ValueError, match="not a Claude model id"):
        spec_for(ModelChoice())


async def test_default_provider_reports_hosted(env):
    env.setenv("ANTHROPIC_API_KEY", KEY)
    p, runtime = provider_for(ModelChoice())
    try:
        assert runtime is None
        assert (p.model, p.effort) == ("claude-haiku-5-5", "low")
        info = p.info()
        assert info.data_leaves_machine and not info.runs_locally
        assert KEY not in repr(vars(p))  # only the SDK client holds it
    finally:
        await p.aclose()


async def test_anthropic_model_choice(env):
    env.setenv("ANTHROPIC_API_KEY", KEY)
    p, _ = provider_for(ModelChoice("anthropic", "claude-haiku-5-5"))
    try:
        assert p.model == "claude-haiku-5-5"
    finally:
        await p.aclose()
    env.delenv("ANTHROPIC_API_KEY")
    with pytest.raises(ValueError, match="ANTHROPIC_API_KEY"):
        provider_for(ModelChoice("anthropic", "claude-haiku-5-5"))


# --- request translation ------------------------------------------------------------------------


async def test_request_shape_and_sampling_params_are_dropped():
    p, client = provider(api_message([{"type": "text", "text": "hi"}]))
    await p.generate(
        [Message.system("be brief"), Message.user("hello")],
        [SPEC],
        GenerateParams(temperature=0.7, max_tokens=500, stop=["END"]),
    )
    (req,) = client.requests
    assert req["system"] == "be brief"
    assert req["messages"] == [{"role": "user", "content": [{"type": "text", "text": "hello"}]}]
    assert req["tools"] == [
        {
            "name": "get_balance",
            "description": "Balance of an address",
            "input_schema": SPEC.parameters,
        }
    ]
    assert req["tool_choice"] == {"type": "auto"}
    assert req["output_config"] == {"effort": "low"}
    assert req["cache_control"] == {"type": "ephemeral"}  # automatic prompt caching
    assert (req["model"], req["max_tokens"], req["stop_sequences"]) == (
        "claude-haiku-5-5", 500, ["END"],
    )  # fmt: skip
    for forbidden in ("temperature", "top_p", "top_k", "thinking"):
        assert forbidden not in req


async def test_default_max_tokens_and_forced_tool_choice_is_not_sent():
    p, client = provider(api_message([{"type": "text", "text": "x"}]))
    await p.generate([Message.user("hi")], [SPEC], GenerateParams(tool_choice="required"))
    req = client.requests[0]
    assert req["max_tokens"] == 16000
    assert req["tool_choice"] == {"type": "auto"}  # "required" can't be enforced


async def test_tool_round_without_state_is_rebuilt_from_parts():
    p, client = provider(api_message([{"type": "text", "text": "ok"}]))
    history = [
        Message.user("balance of 0xA?"),
        Message(
            role="assistant",
            parts=[
                ReasoningPart(text="unsigned reasoning"),
                TextPart(text="Checking."),
                ToolCallPart(id="t1", name="get_balance", arguments='{"address": "0xA"}'),
                ToolCallPart(id="t2", name="get_balance", arguments="not json"),
            ],
        ),
        Message.tool_result("t1", "1 ETH"),
        Message.tool_result("t2", "invalid arguments", is_error=True),
    ]
    await p.generate(history, [SPEC])
    _user, assistant, results = client.requests[0]["messages"]
    assert assistant["content"] == [  # reasoning left out; inputs are objects, not strings
        {"type": "text", "text": "Checking."},
        {"type": "tool_use", "id": "t1", "name": "get_balance", "input": {"address": "0xA"}},
        {"type": "tool_use", "id": "t2", "name": "get_balance", "input": {}},
    ]
    assert results == {  # both results of the turn share one user message
        "role": "user",
        "content": [
            {"type": "tool_result", "tool_use_id": "t1", "content": "1 ETH"},
            {"type": "tool_result", "tool_use_id": "t2", "content": "invalid arguments",
             "is_error": True},
        ],
    }  # fmt: skip


async def test_trailing_assistant_message_is_refused_before_any_call():
    p, client = provider()
    with pytest.raises(ProviderError, match="prefill"):
        await p.generate(
            [Message.user("hi"), Message(role="assistant", parts=[TextPart(text="x")])], []
        )
    assert client.requests == []


# --- response translation and thinking replay ---------------------------------------------------


async def test_thinking_blocks_are_replayed_unchanged_on_the_next_request():
    p, client = provider(
        api_message([THINKING, {"type": "text", "text": "Let me look."}, TOOL_USE], "tool_use"),
        api_message([{"type": "text", "text": "You have 1 ETH."}]),
    )
    first = await p.generate([Message.user("balance of 0xA?")], [SPEC])
    assert first.stop_reason == "tool_use"
    assert first.reasoning == "I should check the balance."
    (call,) = first.tool_calls
    assert (call.id, call.name, json.loads(call.arguments)) == (
        "toolu_1", "get_balance", {"address": "0xA"},
    )  # fmt: skip

    assistant = first.to_message()
    await p.generate(
        [Message.user("balance of 0xA?"), assistant, Message.tool_result("toolu_1", "1 ETH")],
        [SPEC],
    )
    sent = client.requests[1]["messages"][1]
    assert sent["role"] == "assistant"
    types = [b.type for b in sent["content"]]
    assert types == ["thinking", "text", "tool_use"]
    assert sent["content"][0].signature == "sig123"  # the SDK's own blocks, untouched
    assert sent["content"][0].thinking == "I should check the balance."


async def test_provider_state_is_never_serialized():
    p, _ = provider(api_message([THINKING, TOOL_USE], "tool_use"))
    response = await p.generate([Message.user("hi")], [SPEC])
    assert response.provider_state
    assert "provider_state" not in response.model_dump(mode="json")
    assert "sig123" not in response.to_message().model_dump_json()


async def test_state_that_no_longer_matches_the_tool_calls_is_not_replayed():
    p, client = provider(
        api_message([THINKING, TOOL_USE], "tool_use"), api_message([{"type": "text", "text": "x"}])
    )
    first = await p.generate([Message.user("hi")], [SPEC])
    changed = first.to_message().model_copy(
        update={"parts": [ToolCallPart(id="other", name="get_balance", arguments="{}")]}
    )
    await p.generate([Message.user("hi"), changed, Message.tool_result("other", "r")], [SPEC])
    content = client.requests[1]["messages"][1]["content"]
    assert content == [{"type": "tool_use", "id": "other", "name": "get_balance", "input": {}}]


async def test_end_turn_text_and_usage():
    p, _ = provider(api_message([{"type": "text", "text": "done"}]))
    r = await p.generate([Message.user("hi")], [])
    assert (r.text, r.stop_reason) == ("done", "end_turn")
    assert (r.usage.input_tokens, r.usage.output_tokens) == (10, 5)


async def test_refusal_is_reported_not_raised():
    p, _ = provider(
        api_message([], "refusal", stop_details={"type": "refusal", "category": "cyber"})
    )
    r = await p.generate([Message.user("hi")], [])
    assert r.stop_reason == "refusal"
    assert "declined" in r.text and "cyber" in r.text


async def test_max_tokens_keeps_text_and_drops_the_cut_off_tool_call():
    p, _ = provider(api_message([{"type": "text", "text": "partial"}, TOOL_USE], "max_tokens"))
    r = await p.generate([Message.user("hi")], [SPEC])
    assert r.stop_reason == "max_tokens"
    assert r.text == "partial" and r.tool_calls == []


# --- errors -------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("error", "expected"),
    [
        (status_error(anthropic.AuthenticationError, 401), "rejected the API key"),
        (status_error(anthropic.RateLimitError, 429), "rate limit"),
        (status_error(anthropic.InternalServerError, 500), "returned 500"),
        (
            anthropic.APIConnectionError(request=httpx.Request("POST", "https://x")),
            "could not reach",
        ),
    ],
)
async def test_sdk_errors_become_provider_errors(error, expected):
    p, _ = provider(error)
    with pytest.raises(ProviderError, match=expected) as info:
        await p.generate([Message.user("hi")], [])
    assert KEY not in str(info.value)
    assert isinstance(info.value.__cause__, anthropic.AnthropicError)
