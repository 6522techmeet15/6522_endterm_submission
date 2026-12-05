"""ProviderInfo.company: who receives the data when it leaves the machine."""

import asyncio
import sys

import pytest

from agent_core.providers.claude_cli import ClaudeCliProvider
from agent_core.providers.config import ModelChoice, spec_for
from agent_core.providers.factory import build
from agent_core.providers.http_model import HttpModelProvider, company_of


@pytest.mark.parametrize(
    ("host", "company"),
    [
        ("openrouter.ai", "openrouter"),
        ("api.openai.com", "openai"),
        ("API.OPENAI.COM", "openai"),
        ("api.anthropic.com", "anthropic"),
        ("models.example", "other"),
        (None, "other"),
    ],
)
def test_company_of_a_hosted_host(host: str | None, company: str) -> None:
    assert company_of(host) == company


async def test_http_model_says_local_or_the_hosted_company() -> None:
    local = HttpModelProvider("http://127.0.0.1:8080", "m", "openai", num_ctx=1, local=True)
    hosted = HttpModelProvider("https://openrouter.ai/api", "m", "openai", num_ctx=1, api_key="k")
    try:
        assert local.info().company == "local"
        assert hosted.info().company == "openrouter"
    finally:
        await local.aclose()
        await hosted.aclose()


@pytest.mark.parametrize(
    ("url", "local", "gateway"),
    [
        ("http://127.0.0.1:8787", False, None),  # a proxy or gateway on this machine, not built as local
        ("http://localhost:4000", False, None),
        ("http://[::1]:4000", False, None),
        ("http://127.0.0.1:8787", True, "openrouter"),  # local=True cannot undo a gateway
        ("http://192.168.1.5:11434", True, None),  # a local model server on another machine
    ],
)
def test_only_a_local_model_at_a_loopback_address_counts_as_local(url: str, local: bool, gateway: str | None) -> None:
    provider = HttpModelProvider(url, "m", "openai", num_ctx=1, local=local, gateway=gateway)
    info = provider.info()
    asyncio.run(provider.aclose())
    assert (info.runs_locally, info.data_leaves_machine) == (False, True)
    assert info.company != "local"


@pytest.mark.parametrize("base_url", ["http://127.0.0.1:8787/v1", "http://localhost:4000"])
def test_openrouter_through_an_address_on_this_machine_still_leaves_it(monkeypatch: pytest.MonkeyPatch, base_url: str) -> None:
    monkeypatch.setenv("LLM_PROVIDER", "openrouter")
    monkeypatch.setenv("LLM_MODEL", "openai/gpt-4o-mini")
    monkeypatch.setenv("LLM_API_KEY", "k")
    monkeypatch.setenv("LLM_BASE_URL", base_url)
    provider, _ = build(spec_for(ModelChoice()))
    info = provider.info()
    asyncio.run(provider.aclose())
    assert (info.runs_locally, info.data_leaves_machine) == (False, True)


def test_the_configured_local_model_counts_as_local(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LLM_PROVIDER", "ollama")
    monkeypatch.setenv("LOCAL_MODEL_BASE_URL", "http://127.0.0.1:11434")
    monkeypatch.setenv("LOCAL_MODEL_NAME", "qwen3:4b")
    monkeypatch.setenv("LOCAL_MODEL_API", "ollama")
    provider, _ = build(spec_for(ModelChoice()))
    info = provider.info()
    asyncio.run(provider.aclose())
    assert (info.runs_locally, info.data_leaves_machine, info.company) == (True, False, "local")


@pytest.mark.parametrize(
    ("setting", "value", "local_url"),
    [
        ("ZKAPI_BASE_URL", "http://127.0.0.1:8787/v1", "http://localhost:8787"),  # loopback names match
        ("LLM_BASE_URL", "http://127.0.0.1:4000/v1", "http://127.0.0.1:4000"),
        ("LLM_PROXY_URL", "socks5h://127.0.0.1:9050", "http://[::1]:9050"),
    ],
)
def test_the_local_model_cannot_be_a_known_gateway(monkeypatch: pytest.MonkeyPatch, setting: str, value: str, local_url: str) -> None:
    monkeypatch.setenv("LLM_PROVIDER", "ollama")
    monkeypatch.setenv("LOCAL_MODEL_BASE_URL", local_url)
    monkeypatch.setenv("LOCAL_MODEL_NAME", "qwen3:4b")
    monkeypatch.setenv(setting, value)
    with pytest.raises(ValueError, match="not a model on this machine"):
        spec_for(ModelChoice())


def test_a_local_model_on_its_own_port_is_accepted(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LLM_PROVIDER", "ollama")
    monkeypatch.setenv("LOCAL_MODEL_BASE_URL", "http://127.0.0.1:11434")
    monkeypatch.setenv("LOCAL_MODEL_NAME", "qwen3:4b")
    monkeypatch.setenv("ZKAPI_BASE_URL", "http://127.0.0.1:8787/v1")
    monkeypatch.setenv("LLM_PROXY_URL", "socks5h://127.0.0.1:9050")
    assert spec_for(ModelChoice()).local


def test_claude_cli_is_the_claude_app_not_the_api() -> None:
    # A Claude app login (subscription), not an API organisation: no zero data retention there.
    assert ClaudeCliProvider(
        "sonnet", cli=sys.executable
    )  # any executable: info() runs nothing.info().company == "claude_app"
