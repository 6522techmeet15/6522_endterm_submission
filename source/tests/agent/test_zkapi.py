"""The zkapi provider: OpenRouter through the zkAPI client on this machine, and the local model as its
stand-in when the client fails (agent_core/providers/fallback.py)."""

import asyncio

import httpx
import pytest
from tests.agent.fakes import ScriptedProvider, text

import server
from agent_core.agent import Agent, AgentConfig
from agent_core.messages import Message
from agent_core.providers import http_model
from agent_core.providers.base import ModelKeyRefusedError, ModelServiceUnavailableError, ProviderError, ProviderInfo
from agent_core.providers.config import FallbackSpec, HttpSpec, ModelChoice, spec_for
from agent_core.providers.fallback import FallbackProvider, fell_back, start_request
from agent_core.providers.http_model import HttpModelProvider


@pytest.fixture
def zkapi_env(monkeypatch: pytest.MonkeyPatch) -> pytest.MonkeyPatch:
    monkeypatch.setenv("LLM_PROVIDER", "zkapi")
    monkeypatch.setenv("LLM_MODEL", "anthropic/claude-haiku-4.5")
    monkeypatch.setenv("ZKAPI_BASE_URL", "http://127.0.0.1:8787/v1")
    monkeypatch.setenv("LOCAL_MODEL_BASE_URL", "http://127.0.0.1:11434")
    monkeypatch.setenv("LOCAL_MODEL_NAME", "qwen3:4b-instruct")
    monkeypatch.setenv("LOCAL_MODEL_API", "ollama")
    monkeypatch.delenv("ZKAPI_FALLBACK", raising=False)
    return monkeypatch


def test_zkapi_reaches_openrouter_through_the_local_client_with_the_local_model_as_stand_in(zkapi_env: pytest.MonkeyPatch) -> None:
    zkapi_env.setenv("ZKAPI_FALLBACK", "local")
    spec = spec_for(ModelChoice())
    assert isinstance(spec, FallbackSpec)
    assert (spec.main.base_url, spec.main.model, spec.main.api, spec.main.gateway) == (
        "http://127.0.0.1:8787", "anthropic/claude-haiku-4.5", "openai", "openrouter"
    )
    assert isinstance(spec.local, HttpSpec) and spec.local.model == "qwen3:4b-instruct"


def test_the_client_alone_is_the_default_so_a_dead_client_is_an_error_not_a_slow_local_answer(zkapi_env: pytest.MonkeyPatch) -> None:
    # #200: ZKAPI_FALLBACK unset (the fixture removes it), so ethps.toml decides.
    spec = spec_for(ModelChoice())
    assert isinstance(spec, HttpSpec) and spec.gateway == "openrouter"


def test_fallback_none_gives_the_client_alone(zkapi_env: pytest.MonkeyPatch) -> None:
    zkapi_env.setenv("ZKAPI_FALLBACK", "none")
    spec = spec_for(ModelChoice())
    assert isinstance(spec, HttpSpec) and spec.gateway == "openrouter"


def test_zkapi_needs_an_openrouter_model_id(zkapi_env: pytest.MonkeyPatch) -> None:
    zkapi_env.setenv("LLM_MODEL", "")
    with pytest.raises(ValueError, match="OpenRouter model id"):
        spec_for(ModelChoice())


def test_the_client_on_127_0_0_1_never_counts_as_local() -> None:
    # Its address is this machine, but every prompt goes on to OpenRouter.
    provider = HttpModelProvider("http://127.0.0.1:8787", "m", "openai", num_ctx=1, gateway="openrouter")
    info = provider.info()
    assert (info.runs_locally, info.data_leaves_machine, info.company, info.via) == (False, True, "openrouter", "zkapi")
    asyncio.run(provider.aclose())


class Down(ScriptedProvider):
    """The zkAPI client: not reachable, out of funds, or its route broken."""

    def info(self) -> ProviderInfo:
        return ProviderInfo(runs_locally=False, data_leaves_machine=True, company="openrouter", via="zkapi")

    async def generate(self, messages, tools, params=None):
        self.requests.append((messages, tools, params))
        raise ProviderError("Could not reach the zkAPI client. Check that it is running: ConnectError()")


async def _ask(provider: FallbackProvider) -> tuple[str, bool]:
    start_request()
    response = await provider.generate([Message.user("hi")], [])
    return response.text, fell_back()


def test_the_local_model_answers_when_the_client_fails_and_the_request_says_so() -> None:
    main, local = Down(), ScriptedProvider([text("from the local model")])
    answer, used_local = asyncio.run(_ask(FallbackProvider(main, local)))
    assert (answer, used_local, main.calls, local.calls) == ("from the local model", True, 1, 1)


def test_no_fallback_when_the_client_answers() -> None:
    class Up(Down):
        async def generate(self, messages, tools, params=None):
            return text("from OpenRouter")

    local = ScriptedProvider()
    answer, used_local = asyncio.run(_ask(FallbackProvider(Up(), local)))
    assert (answer, used_local, local.calls) == ("from OpenRouter", False, 0)


def test_the_stand_in_must_run_on_this_machine() -> None:
    with pytest.raises(ValueError, match="must run on this machine"):
        FallbackProvider(ScriptedProvider(), Down())


def test_the_fallback_reports_where_data_goes_when_all_works() -> None:
    assert FallbackProvider(Down(), ScriptedProvider()).info().via == "zkapi"


def test_the_server_marks_a_step_the_local_model_answered() -> None:
    agent = Agent(AgentConfig(name="chat", description="test", system_prompt="x", input_guardrails=[], output_guardrails=[]), FallbackProvider(Down(), ScriptedProvider([text("local")])))
    out, used_local, _ = asyncio.run(server._step_noting_fallback(agent, [Message.user("hi")], "auto", []))
    assert used_local is True and out.output is not None


def test_a_real_http_failure_falls_back() -> None:
    def refuse(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused", request=request)

    main = HttpModelProvider("http://127.0.0.1:8787", "m", "openai", num_ctx=1, gateway="openrouter", transport=httpx.MockTransport(refuse))
    answer, used_local = asyncio.run(_ask(FallbackProvider(main, ScriptedProvider([text("local")]))))
    assert (answer, used_local) == ("local", True)


# ---- the client's model_policy_unavailable (#507) ----------------------------------------------------------------

POLICY_DOWN = {"error": {"message": "The current model policy could not be loaded. Retry when the model service is available.", "type": "model_policy_unavailable", "code": "model_policy_unavailable", "param": None}}
ANSWER = {"choices": [{"message": {"role": "assistant", "content": "hello"}, "finish_reason": "stop"}]}


def _client(answers: list[tuple[int, dict]], gateway: str | None = "openrouter") -> tuple[HttpModelProvider, list[httpx.Request]]:
    seen: list[httpx.Request] = []

    def reply(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        status, body = answers[min(len(seen), len(answers)) - 1]
        return httpx.Response(status, json=body)

    provider = HttpModelProvider("http://127.0.0.1:8787/v1", "m", "openai", num_ctx=1, gateway=gateway, transport=httpx.MockTransport(reply), chat_path="chat/completions")
    return provider, seen


@pytest.fixture
def no_waits(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    waited: list[float] = []

    async def sleep(seconds: float) -> None:
        waited.append(seconds)

    monkeypatch.setattr(http_model.asyncio, "sleep", sleep)
    return waited


def test_the_client_is_asked_again_while_zkapi_cannot_load_its_model_policy(no_waits: list[float]) -> None:
    provider, seen = _client([(502, POLICY_DOWN), (502, POLICY_DOWN), (200, ANSWER)])
    response = asyncio.run(provider.generate([Message.user("hi")], []))
    assert response.text == "hello"
    assert len(seen) == 3 and no_waits == list(http_model.POLICY_RETRY_WAITS_S)


def test_after_the_retries_the_error_says_zkapis_service_is_briefly_unavailable(no_waits: list[float]) -> None:
    provider, seen = _client([(502, POLICY_DOWN)])
    with pytest.raises(ModelServiceUnavailableError):
        asyncio.run(provider.generate([Message.user("hi")], []))
    assert len(seen) == len(http_model.POLICY_RETRY_WAITS_S) + 1
    assert server._provider_failed_message(ModelServiceUnavailableError("x")) == server.ZKAPI_UNAVAILABLE_MESSAGE


def test_other_failures_are_not_asked_again(no_waits: list[float]) -> None:
    # Another 502 from the client may have paid for the request: it is never sent twice.
    other = {"error": {"code": "anonymous_access_failed", "message": "no"}}
    provider, seen = _client([(502, other), (200, ANSWER)])
    with pytest.raises(ProviderError) as raised:
        asyncio.run(provider.generate([Message.user("hi")], []))
    assert not isinstance(raised.value, ModelServiceUnavailableError)
    # A server that is not the zkAPI client is not asked again for the same code either.
    plain, plain_seen = _client([(502, POLICY_DOWN), (200, ANSWER)], gateway=None)
    with pytest.raises(ProviderError) as plain_raised:
        asyncio.run(plain.generate([Message.user("hi")], []))
    assert not isinstance(plain_raised.value, ModelServiceUnavailableError)
    assert (len(seen), len(plain_seen), no_waits) == (1, 1, [])
    assert server._provider_failed_message(ProviderError("x")) == server.PROVIDER_FAILED_MESSAGE


def test_a_refused_key_says_so_instead_of_blaming_the_model_server(no_waits: list[float]) -> None:
    # A hosted model's provider answering 401 (a wrong or revoked key, which setup saves unchecked from a terminal).
    refused = {"error": {"message": "No auth credentials found", "code": 401}}
    plain, seen = _client([(401, refused)], gateway=None)
    with pytest.raises(ModelKeyRefusedError):
        asyncio.run(plain.generate([Message.user("hi")], []))
    assert len(seen) == 1
    assert server._provider_failed_message(ModelKeyRefusedError("x")) == server.KEY_REFUSED_MESSAGE
    # The zkAPI client's 401 is its own (no key here: the client pays), so it stays a plain model failure.
    gateway, _ = _client([(401, refused)])
    with pytest.raises(ProviderError) as raised:
        asyncio.run(gateway.generate([Message.user("hi")], []))
    assert not isinstance(raised.value, ModelKeyRefusedError)

