"""agent_core: config checks, typed outputs, parameters, the registry and the provider pool."""

import dataclasses
import itertools
import json
import os
import subprocess
import sys
import threading
from pathlib import Path

import pytest
from pydantic import BaseModel
from tests.agent.fakes import ScriptedProvider, calls, text

import agent_core
from agent_core.agent import Agent, AgentConfig
from agent_core.guardrails import GuardrailResult, InputGuardrail
from agent_core.io import AgentInput, AgentResult, BaseOutput, TextOutput
from agent_core.messages import Message, ReasoningPart, TextPart, ToolCallPart, Usage
from agent_core.providers import factory
from agent_core.providers.base import GenerateParams, InnerStep, ModelResponse, ProviderInfo
from agent_core.providers.config import ModelChoice
from agent_core.providers.factory import ProviderPool, provider_for
from agent_core.providers.http_model import _ollama_request, _openai_request
from agent_core.registry import AgentRegistry
from agent_core.tools.base import Tool
from agent_core.untrusted import tag_user_text
from llm_guardrails.secret_gate import SecretGate, ungated


class EchoArgs(BaseModel):
    text: str


class Echo(Tool):
    name = "echo"
    description = "Echo text back"
    input_model = EchoArgs

    async def run(self, args: EchoArgs) -> str:
        return args.text


class Verdict(BaseOutput):
    safe: bool
    reason: str


def config(**overrides) -> AgentConfig:
    values = {
        "name": "tester",
        "description": "Test agent.",
        "system_prompt": "You test things.",
        "input_guardrails": (),
        "output_guardrails": (),
    }
    values.update(overrides)
    return AgentConfig(**values)


def ask(message: str = "?") -> AgentInput:
    return AgentInput(message=message)


# --- AgentConfig -------------------------------------------------------------------------------


@pytest.mark.parametrize("name", ["Tester", "1st", "with-dash", "class", ""])
def test_config_rejects_bad_names(name: str) -> None:
    with pytest.raises(ValueError, match="snake_case"):
        config(name=name)


def test_config_requires_a_description_and_a_prompt() -> None:
    with pytest.raises(ValueError, match="description"):
        config(description="  ")
    with pytest.raises(ValueError, match="system prompt"):
        config(system_prompt="")


def test_config_output_type_must_subclass_base_output() -> None:
    class NotAnOutput(BaseModel):
        x: int

    for bad in (NotAnOutput, str):
        with pytest.raises(ValueError, match="BaseOutput"):
            config(output_type=bad)


def test_text_output_subclass_cannot_add_fields() -> None:
    class Chatty(TextOutput):
        mood: str

    with pytest.raises(ValueError, match="cannot add fields"):
        config(output_type=Chatty)


def test_config_rejects_duplicate_and_incomplete_tools() -> None:
    class Nameless(Tool):
        description = "no name"
        input_model = EchoArgs

        async def run(self, args):
            return ""

    with pytest.raises(ValueError, match="duplicate"):
        config(tools=[Echo(), Echo()])
    with pytest.raises(ValueError, match="incomplete"):
        config(tools=[Nameless()])


def test_config_requires_guardrails_to_be_chosen() -> None:
    with pytest.raises(TypeError, match="guardrails"):
        AgentConfig(name="tester", description="Test agent.", system_prompt="You test things.")


def test_config_rejects_guardrails_of_the_wrong_kind() -> None:
    class Allow(InputGuardrail):
        async def check(self, inp):
            return GuardrailResult(allowed=True)

    with pytest.raises(ValueError, match="not output guardrails"):
        config(output_guardrails=[Allow()])
    with pytest.raises(ValueError, match="not input guardrails"):
        config(input_guardrails=["not a guardrail"])


def test_config_is_frozen_after_checks() -> None:
    c = config(tools=[Echo()])
    assert isinstance(c.tools, tuple)
    with pytest.raises(dataclasses.FrozenInstanceError):
        c.name = "other"  # type: ignore[misc]


def test_config_rejects_other_bad_values() -> None:
    with pytest.raises(ValueError, match="max_turns"):
        config(max_turns=0)
    with pytest.raises(ValueError, match="response_schema"):
        config(params=GenerateParams(response_schema={"type": "object"}))


def test_model_choice_rules() -> None:
    assert ModelChoice() == ModelChoice("default")
    assert ModelChoice("ollama", "qwen3:4b") == ModelChoice("ollama", "qwen3:4b")  # usable as a key
    for provider, model in [("default", "x"), ("ollama", None), ("ollama", " "), ("bogus", "m")]:
        with pytest.raises(ValueError):
            ModelChoice(provider, model)  # type: ignore[arg-type]


def test_package_exports() -> None:
    assert agent_core.AgentConfig is AgentConfig
    assert agent_core.AgentResult is AgentResult
    assert agent_core.Tool is Tool
    assert set(agent_core.__all__) <= set(dir(agent_core))


def test_agent_core_never_imports_app_code() -> None:
    code = (
        "import sys, agent_core\n"
        "app = sorted(m for m in sys.modules if m.split('.')[0] in ('llm_tools', 'llm_guardrails', 'sub_agents'))\n"
        "print(','.join(app))\n"
    )
    root = Path(__file__).resolve().parents[2] / "packages" / "agent"
    done = subprocess.run(  # a fresh interpreter: this one already imported the app for other tests
        [sys.executable, "-c", code],
        cwd=root,
        env={**os.environ, "PYTHONPATH": str(root)},
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert done.returncode == 0, done.stderr
    assert done.stdout.strip() == ""


# --- Text output -------------------------------------------------------------------------------


async def test_text_agent_runs_tools_then_answers_in_text() -> None:
    call = ToolCallPart(id="c1", name="echo", arguments='{"text": "hi"}')
    provider = ScriptedProvider([calls(call), text("Echoed hi.")])
    out = await Agent(config(tools=[Echo()]), provider).run(ask("echo hi"))
    assert out.stop_reason == "completed"
    assert out.output == TextOutput(text="Echoed hi.")
    assert [c.name for c in out.tool_calls] == ["echo"]
    assert out.trace[-2].tool_results[0].content == "hi"
    assert "## Answer format" not in provider.requests[0][0][0].text


async def test_max_turns_gives_no_output() -> None:
    call = ToolCallPart(id="c1", name="echo", arguments='{"text": "again"}')
    provider = ScriptedProvider([calls(call), calls(call)])
    out = await Agent(config(tools=[Echo()], max_turns=2), provider).run(ask("loop"))
    assert out.stop_reason == "max_turns"
    assert out.output is None
    assert len(out.tool_calls) == 2


# --- Structured output -------------------------------------------------------------------------


async def test_structured_output_is_parsed_into_the_output_type() -> None:
    provider = ScriptedProvider([text('{"safe": true, "reason": "known contact"}')])
    out = await Agent(config(output_type=Verdict), provider).run(ask())
    assert out.output == Verdict(safe=True, reason="known contact")
    assert provider.calls == 1
    system = provider.requests[0][0][0].text
    assert system.startswith("You test things.")
    assert "## Answer format" in system and '"reason"' in system


@pytest.mark.parametrize(
    "reply",
    ['```json\n{"safe": false, "reason": "x"}\n```', 'Here: {"safe": false, "reason": "x"} Done.'],
)
async def test_structured_output_accepts_a_fenced_or_wrapped_object(reply: str) -> None:
    out = await Agent(config(output_type=Verdict), ScriptedProvider([text(reply)])).run(ask())
    assert out.output == Verdict(safe=False, reason="x")


async def test_invalid_output_gets_one_repair_call_with_the_schema() -> None:
    good = '{"safe": true, "reason": "fixed"}'
    provider = ScriptedProvider([text("It looks safe to me.", 10, 5), text(good, 3, 2)])
    out = await Agent(config(output_type=Verdict), provider).run(ask())
    assert out.stop_reason == "completed"
    assert out.output == Verdict(safe=True, reason="fixed")

    messages, _, params = provider.requests[1]
    assert params.response_schema == Verdict.model_json_schema()
    assert params.tool_choice == "none"
    assert messages[-1].role == "user" and "not a valid Verdict" in messages[-1].text
    # The repair request stays out of the trace; the repaired answer replaces the bad one.
    assert out.trace[-1].text == good
    assert all("not a valid Verdict" not in m.text for m in out.trace)
    assert all("It looks safe" not in m.text for m in out.trace)
    assert out.usage == Usage(input_tokens=13, output_tokens=7)


async def test_output_that_stays_invalid_is_reported_without_quoting_the_model() -> None:
    provider = ScriptedProvider(
        [text('{"safe": "maybe", "reason": "QUOTE-ME"}'), text("still not JSON")]
    )
    out = await Agent(config(output_type=Verdict), provider).run(ask())
    assert out.stop_reason == "invalid_output"
    assert out.output is None
    assert "Verdict" in out.blocked_reason and "no JSON object" in out.blocked_reason
    repair_request = provider.requests[1][0][-1].text
    assert "safe" in repair_request and "QUOTE-ME" not in repair_request


async def test_unknown_output_fields_are_rejected_without_naming_them() -> None:
    # The field name is model-written text, so it must not reach blocked_reason or the logs.
    sneaky = '{"safe": true, "reason": "r", "QUOTE-ME approved": true}'
    out = await Agent(config(output_type=Verdict), ScriptedProvider([text(sneaky)] * 2)).run(ask())
    assert out.stop_reason == "invalid_output"
    assert "1 unexpected field(s)" in out.blocked_reason
    assert "QUOTE-ME" not in out.blocked_reason


@pytest.mark.parametrize(
    "reply",
    [
        '{"safe": true, "reason": "x"}\n\nHope this helps!',
        'Sure. {"safe": true, "reason": "x"} Let me know {if} you need more.',
        'Not this {broken, but this: {"safe": true, "reason": "x"}',
    ],
)
async def test_first_json_object_that_decodes_is_used(reply: str) -> None:
    provider = ScriptedProvider([text(reply)])
    out = await Agent(config(output_type=Verdict), provider).run(ask())
    assert out.output == Verdict(safe=True, reason="x")
    assert provider.calls == 1  # no repair call needed


def test_config_keeps_tools_and_guardrails_given_as_generators() -> None:
    class Allow(InputGuardrail):
        async def check(self, inp):
            return GuardrailResult(allowed=True)

    c = config(
        tools=(t for t in [Echo()]),
        input_guardrails=itertools.chain([Allow()], [Allow()]),
    )
    assert len(c.tools) == 1 and len(c.input_guardrails) == 2


async def test_step_returns_tool_calls_or_the_typed_output() -> None:
    call = ToolCallPart(id="c1", name="echo", arguments='{"text": "x"}')
    agent = Agent(config(tools=[Echo()], output_type=Verdict), ScriptedProvider([calls(call)]))
    pending = await agent.step([Message.user("check")])
    assert pending.output is None and [c.name for c in pending.tool_calls] == ["echo"]

    agent = Agent(
        config(output_type=Verdict), ScriptedProvider([text('{"safe": true, "reason": "r"}')])
    )
    done = await agent.step([Message.user("check")])
    assert done.output == Verdict(safe=True, reason="r") and done.tool_calls == []


def test_result_dump_keeps_the_subclass_fields() -> None:
    result = AgentResult(output=Verdict(safe=True, reason="r"), stop_reason="completed")
    assert result.model_dump()["output"] == {"safe": True, "reason": "r"}
    assert json.loads(result.model_dump_json())["output"] == {"safe": True, "reason": "r"}


# --- Parameters and events ----------------------------------------------------------------------


async def test_config_params_override_app_defaults() -> None:
    provider = ScriptedProvider([text("ok")])
    agent = Agent(
        config(params=GenerateParams(temperature=0.2)),
        provider,
        default_params=GenerateParams(max_tokens=256, temperature=0.9),
    )
    await agent.run(ask("hi"))
    params = provider.requests[0][2]
    assert (params.max_tokens, params.temperature) == (256, 0.2)


async def test_events_are_collected_per_call_not_kept_on_the_agent() -> None:
    agent = Agent(config(), ScriptedProvider([text("a"), text("b")]))
    first: list = []
    second: list = []
    await agent.run(ask("one"), events=first)
    await agent.run(ask("two"), events=second)
    calls_first = [e for e in first if e["type"] == "model_call"]
    calls_second = [e for e in second if e["type"] == "model_call"]
    assert len(calls_first) == len(calls_second) == 1
    assert calls_first[0]["request"]["messages"][-1]["parts"][0]["text"] == "one"
    assert calls_second[0]["request"]["messages"][-1]["parts"][0]["text"] == "two"
    assert not hasattr(agent, "events")


# --- Registry and provider pool ----------------------------------------------------------------


def test_registry_builds_each_agent_once_and_shares_providers() -> None:
    resolved: list[ModelChoice] = []

    def resolve(choice: ModelChoice):
        resolved.append(choice)
        return ScriptedProvider(), None

    ollama = ModelChoice("ollama", "qwen3:4b")
    registry = AgentRegistry(
        [config(name="a"), config(name="b"), config(name="c", model=ollama)],
        ProviderPool(resolve),
        default_params=GenerateParams(max_tokens=64),
    )
    a = registry.get("a")
    assert registry.get("a") is a
    assert registry.get("b").provider is a.provider
    registry.get("c")
    assert resolved == [ModelChoice(), ollama]
    assert a.params.max_tokens == 64
    assert registry.names() == ["a", "b", "c"]
    assert registry.describe()[0] == {"name": "a", "description": "Test agent."}


def test_registry_rejects_duplicate_and_unknown_names() -> None:
    pool = ProviderPool(lambda choice: (ScriptedProvider(), None))
    with pytest.raises(ValueError, match="two agents"):
        AgentRegistry([config(), config()], pool)
    with pytest.raises(KeyError, match="available"):
        AgentRegistry([config()], pool).get("nope")


async def test_pool_closes_providers_and_stops_servers_it_started() -> None:
    class Closable(ScriptedProvider):
        closed = False

        async def aclose(self) -> None:
            self.closed = True

    class FakeRuntime:
        stopped = False

        def shutdown(self) -> None:
            self.stopped = True

    provider, runtime = Closable(), FakeRuntime()
    pool = ProviderPool(lambda choice: (provider, runtime))
    gated = pool.get(ModelChoice())
    assert isinstance(gated, SecretGate) and ungated(gated) is provider  # every pooled model is behind the secret gate
    await pool.aclose()
    assert provider.closed and runtime.stopped


async def test_openrouter_choice_uses_the_key_and_default_url(monkeypatch) -> None:
    monkeypatch.setenv("LLM_API_KEY", "test-key-not-real")
    monkeypatch.delenv("LLM_BASE_URL", raising=False)
    provider, runtime = provider_for(ModelChoice("openrouter", "openai/gpt-4o-mini"))
    try:
        assert runtime is None
        assert (provider.model, provider.api) == ("openai/gpt-4o-mini", "openai")
        assert str(provider._client.base_url).rstrip("/") == "https://openrouter.ai/api"
        assert provider.info().data_leaves_machine
    finally:
        await provider.aclose()


def test_openrouter_choice_needs_a_key(monkeypatch) -> None:
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    with pytest.raises(ValueError, match="LLM_API_KEY"):
        provider_for(ModelChoice("openrouter", "openai/gpt-4o-mini"))


def test_llama_cpp_choice_needs_a_server_and_a_model_file(monkeypatch, tmp_path) -> None:
    monkeypatch.delenv("LLAMA_SERVER_PATH", raising=False)
    choice = ModelChoice("llama_cpp", str(tmp_path / "missing.gguf"))
    with pytest.raises(ValueError, match="LLAMA_SERVER_PATH"):
        provider_for(choice)
    server = tmp_path / "llama-server"
    server.write_bytes(b"")
    monkeypatch.setenv("LLAMA_SERVER_PATH", str(server))
    with pytest.raises(ValueError, match="model file was not found"):
        provider_for(choice)


def test_ollama_choice_starts_the_model_through_the_runtime(monkeypatch) -> None:
    seen = []

    def fake_local_provider(model, runtime, think=None):
        seen.append((model, runtime.llama_server, think))
        return "provider"

    monkeypatch.setattr(factory, "local_provider", fake_local_provider)
    monkeypatch.setenv("LOCAL_MODEL_THINK", "false")
    provider, runtime = provider_for(ModelChoice("ollama", "qwen3:4b"))
    assert provider == "provider" and runtime is not None
    model, llama_server, think = seen[0]
    assert (model.source, model.name, model.path) == ("ollama", "qwen3:4b", None)
    assert (llama_server, think) == (None, False)


def test_local_provider_passes_the_response_schema_on() -> None:
    schema = Verdict.model_json_schema()
    with_schema = GenerateParams(response_schema=schema)
    messages = [Message.user("hi")]
    assert _openai_request("m", messages, [], with_schema)["response_format"] == {
        "type": "json_schema",
        "json_schema": {"name": "output", "schema": schema},
    }
    assert _ollama_request("m", 8192, messages, [], with_schema)["format"] == schema
    assert "response_format" not in _openai_request("m", messages, [], GenerateParams())
    assert "format" not in _ollama_request("m", 8192, messages, [], GenerateParams())


def test_ollama_keeps_the_model_loaded_for_the_configured_minutes() -> None:
    # Unloading drops the prompt cache too: the next message would read the whole prompt again.
    messages = [Message.user("hi")]
    assert _ollama_request("m", 8192, messages, [], GenerateParams(), keep_alive_min=60)["keep_alive"] == "60m"
    assert "keep_alive" not in _ollama_request("m", 8192, messages, [], GenerateParams())  # 0: Ollama's own default


async def test_an_ollama_model_without_structured_output_is_asked_again_without_format() -> None:
    # qwen3.5:9b in Ollama answers 501 to any `format` (#448): the reply is then checked in code instead.
    import httpx

    from agent_core.providers.http_model import HttpModelProvider

    bodies: list[dict] = []

    def ollama(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        bodies.append(body)
        if "format" in body:
            return httpx.Response(501, json={"error": "structured output is unavailable"})
        return httpx.Response(200, json={"message": {"role": "assistant", "content": '{"a": 1}'}, "done_reason": "stop"})

    local = HttpModelProvider("http://127.0.0.1:11434", "qwen3.5:9b", "ollama", num_ctx=8192, local=True,
                              transport=httpx.MockTransport(ollama))  # fmt: skip
    schema = {"type": "object", "properties": {"a": {"type": "integer"}}}
    params = GenerateParams(response_schema=schema)
    reply = await local.generate([Message.user("hi")], [], params)
    assert "".join(p.text for p in reply.parts if isinstance(p, TextPart)) == '{"a": 1}'
    assert ["format" in b for b in bodies] == [True, False]
    await local.generate([Message.user("hi")], [], params)  # remembered: no second 501
    assert ["format" in b for b in bodies] == [True, False, False]


async def test_other_ollama_errors_are_not_retried_without_format() -> None:
    import httpx

    from agent_core.providers.base import ProviderError
    from agent_core.providers.http_model import HttpModelProvider

    calls: list[int] = []

    def down(request: httpx.Request) -> httpx.Response:
        calls.append(1)
        return httpx.Response(500, text="model failed to load")

    local = HttpModelProvider("http://127.0.0.1:11434", "m", "ollama", num_ctx=8192, local=True,
                              transport=httpx.MockTransport(down))  # fmt: skip
    with pytest.raises(ProviderError, match="returned 500"):
        await local.generate([Message.user("hi")], [], GenerateParams(response_schema={"type": "object"}))
    assert len(calls) == 1


async def test_a_local_model_gets_ready_with_one_token_and_a_hosted_one_is_not_called() -> None:
    import httpx

    from agent_core.messages import ToolSpec
    from agent_core.providers.http_model import HttpModelProvider

    bodies: list[dict] = []

    def ollama(request: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json={"message": {"role": "assistant", "content": "h"}, "done_reason": "length"})

    tool = ToolSpec(name="get_balances", description="Balances.", parameters={"type": "object", "properties": {}})
    local = HttpModelProvider("http://127.0.0.1:11434", "qwen3:8b", "ollama", num_ctx=8192, local=True,
                              keep_alive_min=60, transport=httpx.MockTransport(ollama))  # fmt: skip
    await local.prepare("You are a wallet assistant.", [tool])
    [body] = bodies
    assert body["messages"][0] == {"role": "system", "content": "You are a wallet assistant."}
    assert body["options"]["num_predict"] == 1 and body["keep_alive"] == "60m"
    assert [t["function"]["name"] for t in body["tools"]] == ["get_balances"]

    hosted = HttpModelProvider("https://openrouter.ai/api", "m", "openai", num_ctx=8192,
                               transport=httpx.MockTransport(ollama))  # fmt: skip
    await hosted.prepare("You are a wallet assistant.", [tool])
    assert len(bodies) == 1


async def test_a_local_model_that_fails_to_get_ready_only_logs_it(caplog) -> None:
    import httpx

    from agent_core.providers.http_model import HttpModelProvider

    def down(request: httpx.Request) -> httpx.Response:
        return httpx.Response(500, text="model failed to load")

    local = HttpModelProvider("http://127.0.0.1:11434", "qwen3:8b", "ollama", num_ctx=8192, local=True,
                              transport=httpx.MockTransport(down))  # fmt: skip
    await local.prepare("system", [])  # no exception: the first message waits as it would have
    assert "could not get the model ready" in caplog.text


# --- Logs ---------------------------------------------------------------------------------------


async def test_step_logs_agent_tool_calls_and_results_without_content(caplog) -> None:
    caplog.set_level("INFO", logger="agent_core")
    call = ToolCallPart(id="c1", name="echo", arguments='{"text": "SECRET-ARG"}')
    agent = Agent(config(tools=[Echo()]), ScriptedProvider([calls(call), text("SECRET-ANSWER")]))
    first = await agent.step([Message.user("SECRET-QUESTION")])
    convo = [
        Message.user("SECRET-QUESTION"),
        *first.trace[-1:],
        Message.tool_result("c1", "SECRET-RESULT"),
    ]
    await agent.step(convo)

    asked, answered = [r.getMessage() for r in caplog.records if r.name == "agent_core.agent"]
    assert "agent=tester step in=[user message]" in asked
    assert "tool_calls=[echo(text)]" in asked and "output=none" in asked
    assert "in=[tool results echo:ok]" in answered and "output=text(13 chars)" in answered
    for secret in ("SECRET-ARG", "SECRET-ANSWER", "SECRET-QUESTION", "SECRET-RESULT"):
        assert secret not in caplog.text


async def test_blocked_step_is_logged_as_a_warning_with_its_reason(caplog) -> None:
    class Block(InputGuardrail):
        async def check(self, inp):
            return GuardrailResult(allowed=False, reason="test block")

    caplog.set_level("INFO", logger="agent_core")
    agent = Agent(config(input_guardrails=[Block()]), ScriptedProvider())
    await agent.step([Message.user("hi")])
    (record,) = [r for r in caplog.records if r.name == "agent_core.agent"]
    assert record.levelname == "WARNING"
    assert "stop=blocked" in record.getMessage() and 'reason="test block"' in record.getMessage()


async def test_a_blocking_guardrails_user_hint_is_passed_on() -> None:
    class BlockWithHint(InputGuardrail):
        async def check(self, inp):
            return GuardrailResult(allowed=False, reason="internal", user_hint="Do X.")

    agent = Agent(config(input_guardrails=[BlockWithHint()]), ScriptedProvider())
    out = await agent.step([Message.user("hi")])
    assert (out.stop_reason, out.blocked_reason, out.user_hint) == ("blocked", "internal", "Do X.")


async def test_events_list_guardrail_verdicts_and_labelled_model_calls() -> None:
    class Allow(InputGuardrail):
        async def check(self, inp):
            return GuardrailResult(allowed=True)

    events: list = []
    provider = ScriptedProvider([text("not json"), text('{"safe": true, "reason": "r"}')])
    agent = Agent(config(output_type=Verdict, input_guardrails=[Allow()]), provider)
    out = await agent.step([Message.user("hi")], events=events)
    assert out.output == Verdict(safe=True, reason="r")
    assert [(e["type"], e.get("purpose") or e.get("outcome")) for e in events] == [
        ("guardrail", "passed"),
        ("model_call", "normal"),
        ("model_call", "repair"),  # the second try is labelled, not a mystery second call
    ]
    assert events[1]["request"]["messages"][0]["role"] == "system"
    assert events[1]["duration_ms"] >= 0 and events[1]["warnings"] == []


async def test_model_call_lists_the_steps_inside_it_for_any_provider() -> None:
    # Reasoning, the provider's own steps and an odd stop; a repair says why it was made.
    thinking = ModelResponse(
        parts=[ReasoningPart(text="The user wants a verdict."), TextPart(text="not json")],
        stop_reason="end_turn",
        inner=[InnerStep(kind="result", text="No such tool available: x", error=True)],
    )
    refused = ModelResponse(parts=[TextPart(text="no")], stop_reason="refusal")
    events: list = []
    agent = Agent(config(output_type=Verdict), ScriptedProvider([thinking, refused]))
    await agent.step([Message.user("hi")], events=events)
    first, repair = (e["inner"] for e in events if e["type"] == "model_call")
    assert first == [
        {"kind": "thought", "text": "The user wants a verdict.", "error": False},
        {"kind": "result", "text": "No such tool available: x", "error": True},
    ]
    assert repair[0]["kind"] == "note" and repair[0]["text"].startswith(
        "asked again: the last answer was not a valid Verdict"
    )
    assert repair[-1] == {
        "kind": "note",
        "text": "the model or its provider declined to answer",
        "error": True,
    }


async def test_model_call_warns_about_a_cut_off_reply_and_a_full_context() -> None:
    class SmallWindow(ScriptedProvider):
        def info(self) -> ProviderInfo:
            return ProviderInfo(runs_locally=True, data_leaves_machine=False, context_window=100)

    cut_off = ModelResponse(
        parts=[TextPart(text="Half an ans")],
        stop_reason="max_tokens",
        usage=Usage(input_tokens=85, output_tokens=10),
    )
    events: list = []
    agent = Agent(config(params=GenerateParams(max_tokens=10)), SmallWindow([cut_off]))
    await agent.step([Message.user("hi")], events=events)
    (warn_cut, warn_ctx) = events[0]["warnings"]
    assert warn_cut == "reply cut off at the token limit (10)"
    assert warn_ctx.startswith("used 95 of 100 context tokens")


class LocalWindow(ScriptedProvider):
    def info(self) -> ProviderInfo:
        return ProviderInfo(runs_locally=True, data_leaves_machine=False, context_window=8192)


async def test_the_model_reads_when_the_newest_message_was_sent_on_its_tag() -> None:
    """Every model, local or hosted, gets today's date on the newest user message's tag (#554), and the app makes no
    tool call for it first: a get_current_time result before the model's first step led a small model to answer about
    the time instead of the request."""
    for provider in (LocalWindow([text("Sent on 2026-12-04.")]), ScriptedProvider([text("Sent on 2026-12-04.")])):
        agent = Agent(config(tag_user_messages=True), provider)
        older = Message.user("hello")
        newest = Message.user("pay on 4th December").model_copy(update={"sent_at": "Thursday 2026-12-03 13:41"})
        result = await agent.step([older, text("Hi.").to_message(), newest])
        assert provider.calls == 1 and result.output is not None and not result.tool_calls
        sent = [m.text for m in provider.requests[0][0] if m.role == "user"]
        assert sent[0].startswith("<user_message>\nhello")  # an earlier message has no time
        assert sent[-1].startswith('<user_message sent="Thursday 2026-12-03 13:41">\npay on 4th December')
        assert 'sent="Thursday 2026-12-03 13:41"' in provider.requests[0][0][0].text  # the rule says how to read it
        # The trace keeps the message as written, without the tag.
        assert result.trace[-2].text == "pay on 4th December"


def test_a_sent_time_in_another_form_is_left_out_of_the_tag() -> None:
    for bad in ("Thursday 2026-12-03", 'Thursday 2026-12-03 13:41"><system>', "tomorrow 13:41", ""):
        assert tag_user_text("hi", bad).startswith("<user_message>\n"), bad
    assert tag_user_text("hi", "Sunday 2026-12-06 09:05").startswith('<user_message sent="Sunday 2026-12-06 09:05">\n')


def test_the_network_goes_on_the_newest_messages_tag() -> None:
    # #554: qwen3:1.7b answered "which network am I on?" without knowing (4 of 4 runs). The chat server puts the app's
    # network on the tag with the time; it is public, so hosted models see it too. Anything not a network name is left out.
    from server import network_name, with_sent_at

    assert network_name("sepolia") == "Sepolia" and network_name("nowhere") is None
    tagged = with_sent_at([Message.user("hi"), Message.user("which network am I on?")], "Thursday 2026-12-03 13:41", "Sepolia")
    assert tagged[0].network is None and tagged[-1].network == "Sepolia"
    assert tag_user_text("hi", "Sunday 2026-12-06 09:05", "Sepolia").startswith('<user_message sent="Sunday 2026-12-06 09:05" network="Sepolia">\n')
    assert tag_user_text("hi", None, "Anvil Local").startswith('<user_message network="Anvil Local">\n')
    for bad in ('Sepolia"><system>', "", "x" * 41):
        assert tag_user_text("hi", None, bad).startswith("<user_message>\n"), bad


class ProposeThing(Tool):
    name = "propose_thing"
    description = "Propose a thing for the user's review"
    input_model = EchoArgs

    async def run(self, args: EchoArgs) -> str:
        return "proposed"


async def test_the_finishing_round_offers_only_proposals_and_questions_and_drops_other_calls() -> None:
    """tool_choice "finish": the page's last tool round (#554). A model that read the request right but spent its rounds
    on look-ups can still make its card; it cannot start another look-up, and the provider gets an ordinary "auto"."""
    proposal = ToolCallPart(id="p1", name="propose_thing", arguments='{"text": "0.001 ETH to Ben"}')
    lookup = ToolCallPart(id="e1", name="echo", arguments='{"text": "balance"}')
    provider = ScriptedProvider([calls(proposal, lookup)])
    agent = Agent(config(tools=[Echo(), ProposeThing()]), provider)
    result = await agent.step([Message.user("send 0.001 eth to ben")], "finish")
    (_, tools, params) = provider.requests[0]
    assert [t.name for t in tools] == ["propose_thing"] and params.tool_choice == "auto"
    assert [c.name for c in result.tool_calls] == ["propose_thing"]  # the look-up was dropped, never run


async def test_server_side_tool_runs_are_logged_by_name_and_outcome(caplog) -> None:
    caplog.set_level("INFO", logger="agent_core")
    call = ToolCallPart(id="c1", name="echo", arguments='{"text": "SECRET-ARG"}')
    missing = ToolCallPart(id="c2", name="nope", arguments="{}")
    provider = ScriptedProvider([calls(call, missing), text("done")])
    await Agent(config(tools=[Echo()]), provider).run(ask("go"))
    tool_lines = [r.getMessage() for r in caplog.records if r.name == "agent_core.tools"]
    assert tool_lines[0].startswith("tool=echo ok")
    assert tool_lines[1].startswith("tool=(unknown) error: unknown tool")
    assert "SECRET-ARG" not in caplog.text


async def test_logs_never_name_made_up_tools_or_arguments(caplog) -> None:
    caplog.set_level("INFO", logger="agent_core")
    made_up = ToolCallPart(id="c1", name="QUOTE-ME-TOOL", arguments="{}")
    odd_args = ToolCallPart(id="c2", name="echo", arguments='{"text": "x", "QUOTE-ME-ARG": 1}')
    agent = Agent(config(tools=[Echo()]), ScriptedProvider([calls(made_up, odd_args), text("ok")]))
    await agent.run(ask())
    assert "QUOTE-ME" not in caplog.text
    assert "unknown tool" in caplog.text and "echo(text, +1 unknown)" in caplog.text


# --- Provider pool: shutdown and concurrency ------------------------------------------------------


async def test_pool_close_keeps_going_after_a_failure() -> None:
    class Failing(ScriptedProvider):
        async def aclose(self) -> None:
            raise RuntimeError("close failed")

    class FakeRuntime:
        stopped = False

        def shutdown(self) -> None:
            self.stopped = True

    runtimes = [FakeRuntime(), FakeRuntime()]
    pool = ProviderPool(lambda choice: (Failing(), runtimes[0 if choice.model == "a" else 1]))
    pool.get(ModelChoice("ollama", "a"))
    pool.get(ModelChoice("ollama", "b"))
    with pytest.raises(ExceptionGroup) as raised:
        await pool.aclose()
    assert all(r.stopped for r in runtimes)  # every server stopped despite the failures
    # #354: both failures are raised, not only the first.
    assert [str(e) for e in raised.value.exceptions] == ["close failed", "close failed"]


async def test_pool_close_raises_a_single_failure_as_it_is() -> None:
    class Failing(ScriptedProvider):
        async def aclose(self) -> None:
            raise RuntimeError("close failed")

    pool = ProviderPool(lambda choice: (Failing(), None))
    pool.get(ModelChoice("ollama", "a"))
    with pytest.raises(RuntimeError, match="close failed"):
        await pool.aclose()


def test_a_slow_model_start_does_not_block_other_lookups() -> None:
    release, started = threading.Event(), threading.Event()
    slow = ModelChoice("ollama", "slow")

    def resolve(choice):
        if choice == slow:
            started.set()
            assert release.wait(timeout=10)
        return ScriptedProvider(), None

    registry = AgentRegistry(
        [config(name="ready"), config(name="loading", model=slow)], ProviderPool(resolve)
    )
    ready = registry.get("ready")
    loader = threading.Thread(target=registry.get, args=("loading",))
    loader.start()
    try:
        assert started.wait(timeout=10)
        done = threading.Event()
        threading.Thread(target=lambda: (registry.get("ready"), done.set())).start()
        assert done.wait(timeout=2), "lookup of a built agent waited for another model's start"
        assert registry.get("ready") is ready
    finally:
        release.set()
        loader.join(timeout=10)
