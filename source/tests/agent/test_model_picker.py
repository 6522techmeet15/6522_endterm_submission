"""The page's model picker, server side (model_picker.py): picks, per-chat effort, providers per pick, the chat's
saved model, and .env writes. No network: OpenRouter providers are built, never called."""

from pathlib import Path

import httpx
import pytest

import chats_db
import model_picker
from agent_core.agent import AgentConfig
from agent_core.messages import Message
from agent_core.providers.base import GenerateParams
from agent_core.providers.config import ModelChoice
from agent_core.providers.factory import ProviderPool
from agent_core.providers.http_model import _openai_request
from agent_core.providers import zkapi as zkapi_probe
from agent_core.providers.zkapi import ClientCheck
from agent_core.registry import AgentRegistry
from model_picker import Pick, PickError, parse_pick


def test_no_pick_is_the_app_wide_model() -> None:
    assert parse_pick(None) is None


def test_a_hosted_pick_keeps_its_effort_and_drops_think() -> None:
    pick = parse_pick({"provider": "openrouter", "id": "openai/gpt-x", "effort": "medium", "think": True})
    assert pick == Pick(ModelChoice("openrouter", "openai/gpt-x"), "medium", None)
    assert pick.params() == GenerateParams(effort="medium")


def test_a_local_pick_keeps_think() -> None:
    pick = parse_pick({"provider": "ollama", "id": "qwen3:8b", "think": False})
    assert pick is not None and pick.think is False and pick.effort is None


@pytest.mark.parametrize(
    "raw",
    [
        "openrouter",
        {"provider": "nope", "id": "x"},
        {"provider": "openrouter", "id": "has space"},
        {"provider": "openrouter", "id": "a/b", "effort": "max"},  # Anthropic's own API only
        {"provider": "ollama", "id": "qwen3:8b", "effort": "low"},  # local models think or not
        {"provider": "llama_cpp", "id": "C:/nowhere/model.gguf"},
    ],
)
def test_bad_picks_are_refused(raw: object) -> None:
    with pytest.raises(PickError):
        parse_pick(raw)


def test_the_claude_cli_can_be_picked() -> None:
    assert parse_pick({"provider": "claude_cli", "id": "haiku"}) is not None


def test_the_claude_cli_refuses_a_model_that_is_not_claude() -> None:
    with pytest.raises(PickError, match="runs only Claude models"):
        parse_pick({"provider": "claude_cli", "id": "openai/gpt-6-luna"})


def test_effort_goes_to_a_hosted_model_as_openrouters_reasoning_setting() -> None:
    body = _openai_request("openai/gpt-x", [Message.user("hi")], [], GenerateParams(), None, "high")
    assert body["reasoning"] == {"effort": "high"}
    assert "reasoning" not in _openai_request("m", [Message.user("hi")], [], GenerateParams())


def test_a_hosted_pick_runs_on_its_own_provider_and_reads_the_chat_masked(monkeypatch: pytest.MonkeyPatch) -> None:
    """server._chat hides private values whenever the agent's provider sends data out: a chat moved to a hosted
    model gets a provider that says so, whatever the app-wide model is."""
    monkeypatch.setenv("LLM_API_KEY", "sk-or-test-key")
    registry = AgentRegistry([AgentConfig(name="chat", description="d", system_prompt="s", input_guardrails=[], output_guardrails=[])], ProviderPool())
    pick = Pick(ModelChoice("openrouter", "openai/gpt-x"), "low")
    low = registry.get("chat", pick.choice, pick.params())
    assert low.provider.info().data_leaves_machine
    assert low.params.effort == "low"
    # Another chat on the same model with another effort: the same provider, its own settings.
    high = registry.get("chat", pick.choice, GenerateParams(effort="high"))
    assert high.provider is low.provider and high.params.effort == "high"
    assert registry.get("chat", pick.choice, pick.params()) is low
    # A new key: the agents and provider built with the old one are dropped.
    assert registry.forget(lambda c: c.provider == "openrouter") == [low.provider]
    assert registry.get("chat", pick.choice, pick.params()) is not low


def test_a_chat_keeps_its_model(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GENERAL_DB", str(tmp_path / "general.db"))
    chats_db.create_chat("c1", "Chat")
    assert chats_db.get_chat("c1")["model"] is None
    model = {"provider": "ollama", "id": "qwen3:8b", "think": False}
    chats_db.update_chat("c1", model=model)
    assert chats_db.get_chat("c1")["model"] == model
    chats_db.update_chat("c1", title="Renamed")  # other changes leave it
    assert chats_db.list_chats()[0]["model"] == model
    chats_db.update_chat("c1", model=None)
    assert chats_db.get_chat("c1")["model"] is None
    with pytest.raises(chats_db.ChatError):
        chats_db.update_chat("c1", model={"provider": "ollama"})


def test_the_key_is_written_in_place_in_env(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    env.write_text("# keys\nLLM_API_KEY=\nOTHER=1\n", encoding="utf-8")
    model_picker.write_env({"LLM_API_KEY": "sk-or-new"}, env)
    assert env.read_text(encoding="utf-8") == "# keys\nLLM_API_KEY=sk-or-new\nOTHER=1\n"


def test_a_pasted_key_with_a_line_break_is_refused() -> None:
    with pytest.raises(PickError):
        model_picker.save_key("openrouter", "sk-or-abc\nEVIL=1")


def test_the_catalog_lists_the_ids_the_zkapi_client_serves_and_keeps_its_answer(monkeypatch: pytest.MonkeyPatch) -> None:
    """Only ids a pick may name; the client is asked once per _ZKAPI_KEEP_S (a client that is down costs a wait)."""
    asked: list[str] = []

    def check(base_url: str) -> ClientCheck:
        asked.append(base_url)
        return ClientCheck("ok", ("anthropic/claude-haiku-5.5", "bad id with spaces", "meta/llama-5"))

    monkeypatch.setattr(zkapi_probe, "check_client", check)
    monkeypatch.setattr(model_picker, "_zkapi_seen", None)
    status = model_picker.cloud_status()
    assert status["zkapi"] == "ok"
    assert status["zkapiModels"] == ["anthropic/claude-haiku-5.5", "meta/llama-5"]
    assert model_picker.cloud_status()["zkapiModels"] == status["zkapiModels"]
    assert len(asked) == 1


def test_a_zkapi_client_that_does_not_answer_lists_no_models(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(zkapi_probe, "check_client", lambda _url: ClientCheck("unreachable"))
    monkeypatch.setattr(model_picker, "_zkapi_seen", None)
    assert model_picker.cloud_status() | {"keys": {}} == {"keys": {}, "zkapi": "unreachable", "zkapiModels": []}


def test_the_catalog_says_which_keys_are_saved(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("LLM_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(model_picker, "_zkapi_seen", (float("inf"), ClientCheck("unreachable")))
    assert model_picker.cloud_status()["keys"] == {"openrouter": False, "anthropic": False, "openai": True, "gemini": False}


@pytest.mark.parametrize(
    ("raw", "effort"),
    [
        ({"provider": "anthropic", "id": "claude-haiku-5-5", "effort": "max"}, "max"),
        ({"provider": "openai", "id": "gpt-6-luna", "effort": "high"}, "high"),
        ({"provider": "gemini", "id": "gemini-4-neon"}, None),
    ],
)
def test_a_company_can_be_picked_by_its_own_id(raw: dict[str, str], effort: str | None) -> None:
    assert parse_pick(raw) == Pick(ModelChoice(raw["provider"], raw["id"]), effort, None)


@pytest.mark.parametrize(
    "raw",
    [
        {"provider": "openai", "id": "openai/gpt-6-luna"},  # an OpenRouter id
        {"provider": "anthropic", "id": "anthropic/claude-haiku-5.5"},
        {"provider": "gemini", "id": "gemini-4-neon", "effort": "low"},  # Gemini thinks as it needs
        {"provider": "openai", "id": "gpt-6-luna", "effort": "max"},  # Anthropic's own API only
    ],
)
def test_a_company_pick_it_cannot_run_is_refused(raw: dict[str, str]) -> None:
    with pytest.raises(PickError):
        parse_pick(raw)


@pytest.mark.parametrize(
    ("route", "env", "url", "header"),
    [
        ("openrouter", "LLM_API_KEY", "https://openrouter.ai/api/v1/key", ("authorization", "Bearer key-12345")),
        ("anthropic", "ANTHROPIC_API_KEY", "https://api.anthropic.com/v1/models", ("x-api-key", "key-12345")),
        ("openai", "OPENAI_API_KEY", "https://api.openai.com/v1/models", ("authorization", "Bearer key-12345")),
        ("gemini", "GEMINI_API_KEY", "https://generativelanguage.googleapis.com/v1beta/openai/models", ("x-goog-api-key", "key-12345")),
    ],
)
def test_each_key_is_checked_with_its_own_company_and_saved_under_its_own_name(
    monkeypatch: pytest.MonkeyPatch, route: str, env: str, url: str, header: tuple[str, str]
) -> None:
    asked: list[httpx.Request] = []
    written: list[dict[str, str]] = []

    def company(request: httpx.Request) -> httpx.Response:
        asked.append(request)
        return httpx.Response(200, json={})

    monkeypatch.setattr(model_picker, "_client", lambda _url, _name: httpx.Client(transport=httpx.MockTransport(company)))
    monkeypatch.setattr(model_picker, "write_env", written.append)
    monkeypatch.delenv(env, raising=False)
    model_picker.save_key(route, " key-12345 ")
    assert [str(r.url) for r in asked] == [url]
    assert asked[0].headers[header[0]] == header[1]
    assert written == [{env: "key-12345"}]
    assert model_picker.os.environ[env] == "key-12345"
    monkeypatch.delenv(env)


@pytest.mark.parametrize(("status", "words"), [(400, "does not accept"), (401, "does not accept"), (503, "could not check")])
def test_a_refused_key_is_not_saved(monkeypatch: pytest.MonkeyPatch, status: int, words: str) -> None:
    monkeypatch.setattr(model_picker, "_client", lambda _url, _name: httpx.Client(transport=httpx.MockTransport(lambda _r: httpx.Response(status))))
    monkeypatch.setattr(model_picker, "write_env", lambda _values: pytest.fail("saved a refused key"))
    with pytest.raises(PickError, match=f"Google {words}"):
        model_picker.save_key("gemini", "key-12345")


def test_a_key_for_an_unknown_route_is_refused() -> None:
    with pytest.raises(PickError):
        model_picker.save_key("zkapi", "key-12345")
