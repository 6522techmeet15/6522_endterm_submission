import asyncio
import json

import httpx
import pytest
from pydantic import BaseModel

from agent_core import settings
from agent_core.messages import ToolCallPart
from agent_core.providers.config import ModelChoice, spec_for
from agent_core.providers.factory import provider_for
from agent_core.tools.base import Tool
from agent_core.tools.registry import ToolRegistry


class EchoArgs(BaseModel):
    text: str


class Echo(Tool):
    name = "echo"
    description = "Echo text back"
    input_model = EchoArgs

    async def run(self, args: EchoArgs) -> str:
        if args.text == "boom":
            raise RuntimeError("boom")
        return args.text


def _call(name: str, arguments: str):
    registry = ToolRegistry([Echo()])
    message = asyncio.run(registry.call(ToolCallPart(id="c1", name=name, arguments=arguments)))
    return message.tool_results[0]


def test_tool_call_results():
    assert _call("echo", '{"text": "hi"}').content == "hi"
    assert _call("echo", '{"text": "hi"}').is_error is False
    assert _call("nope", "{}").is_error
    assert _call("echo", '{"wrong": 1}').is_error
    assert _call("echo", "not json").is_error
    assert _call("echo", '{"text": "boom"}').is_error


def test_a_tool_failure_sends_the_model_the_type_never_the_text():
    """#347: the error's own text can hold a node or proxy address with a key, so the model never reads it."""
    secret = "https://user:KEY-123@node.example/rpc"

    class Failing(Tool):
        name = "failing"
        description = "Fails"
        input_model = EchoArgs

        async def run(self, args: EchoArgs) -> str:
            raise {"connect": httpx.ConnectError, "other": RuntimeError}[args.text](secret)

    def failed(kind: str) -> str:
        registry = ToolRegistry([Failing()])
        call = ToolCallPart(id="c1", name="failing", arguments=json.dumps({"text": kind}))
        result = asyncio.run(registry.call(call)).tool_results[0]
        assert result.is_error and "KEY-123" not in result.content and "node.example" not in result.content
        return result.content

    assert failed("connect") == (
        "tool failed (ConnectError): The tool could not reach the service it needs. "
        "Try again once, then tell the user to check the connection."
    )
    assert failed("other") == "tool failed (RuntimeError)"


def test_registry_rejects_duplicate_names():
    with pytest.raises(ValueError, match="duplicate"):
        ToolRegistry([Echo(), Echo()])


def test_spec_comes_from_input_model():
    (spec,) = ToolRegistry([Echo()]).specs()
    assert spec.name == "echo"
    assert spec.parameters["properties"]["text"]["type"] == "string"


def test_config_running_server(monkeypatch):
    monkeypatch.setenv("LOCAL_MODEL_BASE_URL", "http://127.0.0.1:11434")
    monkeypatch.setenv("LOCAL_MODEL_NAME", "qwen3:4b")
    monkeypatch.setenv("LOCAL_MODEL_API", "ollama")
    monkeypatch.delenv("LOCAL_MODEL_CTX_SIZE", raising=False)
    provider, runtime = provider_for(ModelChoice())
    assert (provider.model, provider.api, provider.num_ctx) == ("qwen3:4b", "ollama", 16384)
    assert runtime is None

    # Unset now means ethps.toml's model name; an empty name (set in a settings file) is refused.
    monkeypatch.delenv("LOCAL_MODEL_NAME")
    monkeypatch.setitem(settings.overrides, "model.local.name", "")
    with pytest.raises(ValueError):
        spec_for(ModelChoice())


def test_config_start_llama_server(monkeypatch, tmp_path):
    for name in ("LOCAL_MODEL_BASE_URL", "LOCAL_MODEL_CTX_SIZE"):
        monkeypatch.delenv(name, raising=False)
    # ethps.toml connects to Ollama by default; starting llama-server needs base_url = "".
    monkeypatch.setitem(settings.overrides, "model.local.base_url", "")
    server, model = tmp_path / "llama-server.exe", tmp_path / "m.gguf"
    server.touch()
    monkeypatch.setenv("LLAMA_SERVER_PATH", str(server))
    monkeypatch.setenv("LOCAL_MODEL_FILE", str(model))
    with pytest.raises(ValueError, match="not a file"):
        spec_for(ModelChoice())

    model.touch()
    config = spec_for(ModelChoice())
    assert (config.llama_server, config.model.path, config.ctx_size) == (server, model, 16384)


async def test_api_key_is_sent_as_bearer_token():
    import httpx

    from agent_core.messages import Message
    from agent_core.providers.http_model import HttpModelProvider

    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["auth"] = request.headers.get("authorization")
        seen["url"] = str(request.url)
        return httpx.Response(200, json={
            "choices": [{"message": {"content": "hi"}, "finish_reason": "stop"}],
        })  # fmt: skip

    provider = HttpModelProvider(
        "https://openrouter.ai/api", "m", "openai", num_ctx=8192,
        transport=httpx.MockTransport(handler), api_key="test-key",
    )  # fmt: skip
    await provider.generate([Message.user("hi")], [])
    await provider.aclose()
    assert seen == {
        "auth": "Bearer test-key",
        "url": "https://openrouter.ai/api/v1/chat/completions",
    }


def test_switch_to_openrouter(monkeypatch):

    monkeypatch.setenv("LLM_PROVIDER", "openrouter")
    monkeypatch.setenv("LLM_API_KEY", "test-key")
    monkeypatch.setenv("LLM_MODEL", "openai/gpt-4o-mini")
    monkeypatch.setenv("LLM_BASE_URL", "https://openrouter.ai/api/v1/")
    monkeypatch.setenv("LOCAL_MODEL_BASE_URL", "http://127.0.0.1:11434")  # ignored
    c = spec_for(ModelChoice())
    assert (c.base_url, c.model, c.api, c.api_key) == (
        "https://openrouter.ai/api", "openai/gpt-4o-mini", "openai", "test-key"
    )
    assert "test-key" not in repr(c)


def test_switch_to_ollama_uses_local_settings(monkeypatch):

    monkeypatch.setenv("LLM_PROVIDER", "ollama")
    monkeypatch.setenv("LLM_API_KEY", "test-key")
    monkeypatch.setenv("LOCAL_MODEL_BASE_URL", "http://127.0.0.1:11434")
    monkeypatch.setenv("LOCAL_MODEL_NAME", "qwen3:8b")
    monkeypatch.setenv("LOCAL_MODEL_API", "ollama")
    monkeypatch.delenv("LOCAL_MODEL_API_KEY", raising=False)
    c = spec_for(ModelChoice())
    assert (c.base_url, c.model, c.api, c.api_key) == (
        "http://127.0.0.1:11434", "qwen3:8b", "ollama", ""
    )


def test_unknown_provider_is_rejected(monkeypatch):
    import pytest


    monkeypatch.setenv("LLM_PROVIDER", "openai_compatible")
    with pytest.raises(ValueError, match="LLM_PROVIDER"):
        spec_for(ModelChoice())


def test_think_flag_reaches_ollama_request(monkeypatch):
    from agent_core.messages import Message
    from agent_core.providers.base import GenerateParams
    from agent_core.providers.http_model import _ollama_request

    monkeypatch.setenv("LLM_PROVIDER", "ollama")
    monkeypatch.setenv("LOCAL_MODEL_BASE_URL", "http://127.0.0.1:11434")
    monkeypatch.setenv("LOCAL_MODEL_NAME", "qwen3:8b")
    monkeypatch.setenv("LOCAL_MODEL_THINK", "false")
    assert spec_for(ModelChoice()).think is False
    body = _ollama_request("qwen3:8b", 4096, [Message.user("hi")], [], GenerateParams(), False)
    assert body["think"] is False
    assert "think" not in _ollama_request("m", 4096, [Message.user("hi")], [], GenerateParams())


def test_think_flag_reaches_llama_server_request():
    from agent_core.messages import Message
    from agent_core.providers.base import GenerateParams
    from agent_core.providers.http_model import _openai_request

    body = _openai_request("m", [Message.user("hi")], [], GenerateParams(), False)
    assert body["chat_template_kwargs"] == {"enable_thinking": False}
    # unset (and OpenRouter, which never sets it): nothing extra is sent
    assert "chat_template_kwargs" not in _openai_request(
        "m", [Message.user("hi")], [], GenerateParams()
    )


async def test_per_call_think_overrides_the_providers_default():
    import json

    import httpx

    from agent_core.messages import Message
    from agent_core.providers.base import GenerateParams
    from agent_core.providers.http_model import HttpModelProvider

    bodies = []

    def handler(request: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json={
            "choices": [{"message": {"content": "hi"}, "finish_reason": "stop"}],
        })  # fmt: skip

    provider = HttpModelProvider(
        "http://127.0.0.1:8080", "m", "openai", num_ctx=4096,
        transport=httpx.MockTransport(handler), think=True, local=True,
    )  # fmt: skip
    await provider.generate([Message.user("hi")], [], GenerateParams(think=False))
    await provider.generate([Message.user("hi")], [])  # unset: the provider's default
    await provider.aclose()
    assert [b["chat_template_kwargs"] for b in bodies] == [
        {"enable_thinking": False},
        {"enable_thinking": True},
    ]


async def test_per_call_think_off_is_dropped_for_an_ollama_model_that_always_thinks():
    import json

    import httpx

    from agent_core.messages import Message
    from agent_core.providers.base import GenerateParams
    from agent_core.providers.http_model import HttpModelProvider

    paths, chats = [], []

    def handler(request: httpx.Request) -> httpx.Response:
        paths.append(request.url.path)
        if request.url.path == "/api/show":
            show = {"capabilities": ["thinking"], "thinking": {"values": [True]}}
            return httpx.Response(200, json=show)
        chats.append(json.loads(request.content))
        return httpx.Response(200, json={"message": {"content": "hi"}, "done_reason": "stop"})

    provider = HttpModelProvider(
        "http://127.0.0.1:11434", "qwen3:4b", "ollama", num_ctx=4096,
        transport=httpx.MockTransport(handler),
    )  # fmt: skip
    for _ in range(2):
        await provider.generate([Message.user("hi")], [], GenerateParams(think=False))
    await provider.aclose()
    assert paths.count("/api/show") == 1  # asked once
    assert all("think" not in body for body in chats)


def test_always_thinks_reads_ollama_show():
    from agent_core.providers.http_model import always_thinks

    # qwen3:4b (Thinking-2507): thinking can't be turned off
    assert always_thinks({"capabilities": ["tools", "thinking"], "thinking": {"values": [True]}})
    assert not always_thinks({"capabilities": ["thinking"], "thinking": {"values": [True, False]}})
    assert not always_thinks({"capabilities": ["completion", "tools"]})
    assert not always_thinks({"capabilities": ["thinking"]})  # older Ollama: no "thinking" field


async def test_a_tool_call_written_as_text_is_read_as_a_tool_call():
    """Qwen through Ollama sometimes writes `<tool_call>{...}</tool_call>` in the content."""
    import httpx

    from agent_core.messages import Message, ToolSpec
    from agent_core.providers.http_model import HttpModelProvider

    content = (
        "Checking.\n<tool_call>\n"
        '{"name": "get_recent_activity", "arguments": {"address": "0x9a29"}}\n</tool_call>'
    )

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"message": {"content": content}, "done_reason": "stop"})

    tool = ToolSpec(name="get_recent_activity", description="d", parameters={"type": "object"})
    provider = HttpModelProvider(
        "http://127.0.0.1:11434", "qwen3:8b", "ollama", num_ctx=4096,
        transport=httpx.MockTransport(handler),
    )  # fmt: skip
    response = await provider.generate([Message.user("hi")], [tool])
    assert response.stop_reason == "tool_use"
    assert [(c.name, c.arguments) for c in response.tool_calls] == [
        ("get_recent_activity", '{"address": "0x9a29"}')
    ]
    assert response.text == "Checking."

    # A name that was not offered, or broken JSON, stays text.
    assert (await provider.generate([Message.user("hi")], [])).tool_calls == []
    await provider.aclose()


def test_text_tool_calls_need_every_block_to_parse():
    from agent_core.messages import TextPart
    from agent_core.providers.base import ModelResponse
    from agent_core.providers.http_model import recover_text_tool_calls

    def reply(text: str) -> ModelResponse:
        return ModelResponse(parts=[TextPart(text=text)], stop_reason="end_turn")

    good = '<tool_call>{"name": "a", "arguments": {}}</tool_call>'
    assert len(recover_text_tool_calls(reply(good + good), {"a"}).tool_calls) == 2
    assert recover_text_tool_calls(reply(good + "<tool_call>{oops</tool_call>"), {"a"}).tool_calls == []
    assert recover_text_tool_calls(reply(good), {"b"}).tool_calls == []
    unclosed = '<tool_call>{"name": "a", "arguments": {"x": 1}}'
    assert recover_text_tool_calls(reply(unclosed), {"a"}).tool_calls[0].arguments == '{"x": 1}'
