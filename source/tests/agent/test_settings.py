"""ethps.toml loader: precedence, type and range checks, refusal of secrets and unknown keys."""

from decimal import Decimal
from pathlib import Path

import pytest

from agent_core import settings
from agent_core.settings import SettingsError


@pytest.fixture
def files(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    """Point the loader at a copy of ethps.toml (and an optional local file) in tmp_path."""
    base = tmp_path / "ethps.toml"
    base.write_text(settings.SETTINGS_FILE.read_text(encoding="utf-8"), encoding="utf-8")
    local = tmp_path / "ethps.local.toml"
    monkeypatch.setattr(settings, "SETTINGS_FILE", base)
    monkeypatch.setattr(settings, "LOCAL_SETTINGS_FILE", local)
    monkeypatch.delenv(settings.IGNORE_LOCAL_ENV, raising=False)
    settings._file_values.cache_clear()
    yield base, local
    settings._file_values.cache_clear()


def test_committed_file_is_complete_and_valid() -> None:
    settings.validate()
    assert settings.get("network.name") == "sepolia"  # the project's default network
    assert settings.get("ports.chat_server") == 8000
    assert settings.get("wallet.default_limit_eth") == Decimal(1)


def test_every_schema_key_is_in_the_committed_file_and_nothing_else() -> None:
    import tomllib

    values = settings._flatten(tomllib.loads(settings.SETTINGS_FILE.read_text(encoding="utf-8")))
    assert set(values) == set(settings.schema()["settings"])


def test_precedence_env_over_local_over_file(files, monkeypatch: pytest.MonkeyPatch) -> None:
    _, local = files
    monkeypatch.delenv("ETHPS_CHAT_PORT", raising=False)
    assert settings.get("ports.chat_server") == 8000
    local.write_text("[ports]\nchat_server = 8100\n", encoding="utf-8")
    settings._file_values.cache_clear()
    assert settings.get("ports.chat_server") == 8100
    monkeypatch.setenv("ETHPS_CHAT_PORT", "8200")
    assert settings.get("ports.chat_server") == 8200
    monkeypatch.setitem(settings.overrides, "ports.chat_server", 8300)
    assert settings.get("ports.chat_server") == 8300


def test_an_empty_environment_variable_counts_as_unset(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LLM_MAX_TOKENS", "")
    assert settings.get("model.max_tokens") == 0
    monkeypatch.setenv("LOCAL_MODEL_NAME", "  ")
    assert settings.get("model.local.name") == "qwen3:8b"


def test_tests_ignore_the_local_file(files, monkeypatch: pytest.MonkeyPatch) -> None:
    _, local = files
    local.write_text("[agent]\nmax_tool_rounds = 3\n", encoding="utf-8")
    settings._file_values.cache_clear()
    monkeypatch.setenv(settings.IGNORE_LOCAL_ENV, "1")
    assert settings.get("agent.max_tool_rounds") == 4


def test_any_of_several_env_names_overrides(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ETHPS_NETWORK", raising=False)
    monkeypatch.setenv("VITE_NETWORK", "ANVIL")
    assert settings.get("network.name") == "anvil"
    monkeypatch.setenv("ETHPS_NETWORK", "sepolia")  # listed first, so it wins
    assert settings.get("network.name") == "sepolia"


@pytest.mark.parametrize(
    ("raw", "expected"), [("true", True), (" ON ", True), ("1", True), ("false", False), ("verbose", False)]
)
def test_bool_env_keeps_the_old_meaning(monkeypatch: pytest.MonkeyPatch, raw: str, expected: bool) -> None:
    monkeypatch.setenv("ETHPS_DEBUG", raw)
    assert settings.get("app.debug") is expected


@pytest.mark.parametrize(
    ("name", "raw", "fragment"),
    [
        ("ETHPS_CHAT_PORT", "80", "between 1024 and 65535"),
        ("ETHPS_CHAT_PORT", "eighty", "whole number"),
        ("LLM_PROVIDER", "gpt", "must be one of"),
        ("ETHPS_ALLOWED_ORIGINS", "*", 'not "*"'),
        ("ETHPS_ALLOWED_ORIGINS", "localhost:5173", "http:// or https://"),
        ("LOCAL_MODEL_THINK", "maybe", "true, false or auto"),
        ("LLM_BASE_URL", "ftp://x", "http:// or https://"),
    ],
)
def test_bad_environment_values_name_the_variable_and_the_fix(
    monkeypatch: pytest.MonkeyPatch, name: str, raw: str, fragment: str
) -> None:
    monkeypatch.setenv(name, raw)
    with pytest.raises(SettingsError) as caught:
        settings.validate()
    message = str(caught.value)
    assert name in message and fragment in message and "then restart" in message


@pytest.mark.parametrize(
    ("toml", "fragment"),
    [
        ("[rate_limits]\nmax_concurrent_chats = 0\n", "between 1 and 16"),
        ("[rate_limits]\nchat_per_min = 100000\n", "between 1 and 600"),
        ("[wallet]\nswap_slippage_bps = 5000\n", "between 1 and 500"),
        ("[wallet]\nlimit_ceiling_eth = \"1000\"\n", "between 0.000001 and 100"),
        ("[wallet]\ndefault_limit_eth = 5\n", "number written as text"),
        ("[wallet]\ndefault_limit_eth = \"50\"\nlimit_ceiling_eth = \"10\"\n", "not be more than"),
        ("[document_reader.sandbox]\nmemory_limit_mb = 100000\n", "between 128 and 4096"),
        ("[app]\ndebug = \"yes\"\n", "true or false"),
        ("[web]\norigins = []\n", "at least one"),
        ("[agent]\nmax_turn = 3\n", "not a setting"),
        ("[model]\napi_key = \"sk-not-real\"\n", "looks like a secret"),
        ("[intent_reader]\nteam_key = \"x\"\n", "looks like a secret"),
        ("[chat_server\n", "not valid TOML"),
    ],
)
def test_bad_local_file_values_are_refused(files, toml: str, fragment: str) -> None:
    _, local = files
    local.write_text(toml, encoding="utf-8")
    settings._file_values.cache_clear()
    with pytest.raises(SettingsError, match="ethps.local.toml|wallet.default_limit_eth") as caught:
        settings.validate()
    assert fragment in str(caught.value)


def test_a_setting_missing_from_ethps_toml_is_refused(files) -> None:
    base, _ = files
    base.write_text(base.read_text(encoding="utf-8").replace("max_tool_rounds = 4\n", ""), encoding="utf-8")
    settings._file_values.cache_clear()
    with pytest.raises(SettingsError, match="missing agent.max_tool_rounds"):
        settings.validate()


def test_unknown_keys_raise_keyerror() -> None:
    with pytest.raises(KeyError):
        settings.get("app.nope")


# ---- [ports] (#91) -----------------------------------------------------------------------------------


def test_text_settings_name_ports_and_get_their_values() -> None:
    assert settings.get("web.origins") == ["http://localhost:5173", "http://127.0.0.1:5173"]
    assert settings.get("model.local.base_url") == "http://127.0.0.1:11434"


def test_changing_a_port_moves_the_settings_that_name_it(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ETHPS_WEB_PORT", "5200")
    monkeypatch.setenv("ETHPS_OLLAMA_PORT", "11500")
    assert settings.get("web.origins") == ["http://localhost:5200", "http://127.0.0.1:5200"]
    assert settings.get("model.local.base_url") == "http://127.0.0.1:11500"


def test_an_environment_value_may_name_a_port(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ETHPS_ALLOWED_ORIGINS", "http://localhost:{ports.web}")
    assert settings.get("web.origins") == ["http://localhost:5173"]


def test_naming_a_port_that_does_not_exist_is_refused(files) -> None:
    _, local = files
    local.write_text('[web]\norigins = ["http://localhost:{ports.nope}"]\n', encoding="utf-8")
    settings._file_values.cache_clear()
    with pytest.raises(SettingsError) as caught:
        settings.get("web.origins")
    message = str(caught.value)
    assert "ethps.local.toml: web.origins" in message and "{ports.nope}" in message
    assert "{ports.web}" in message  # lists the ports that do exist


def test_two_services_on_one_port_are_refused(files) -> None:
    _, local = files
    local.write_text("[ports]\nanvil = 8000\n", encoding="utf-8")
    settings._file_values.cache_clear()
    with pytest.raises(SettingsError, match="Every service needs its own port") as caught:
        settings.validate()
    assert "ports.chat_server" in str(caught.value) and "ports.anvil" in str(caught.value)


def test_the_old_port_settings_are_gone(files) -> None:
    """chat_server.port and document_reader.port moved to [ports]; an old local file says so by name."""
    _, local = files
    local.write_text("[chat_server]\nport = 8100\n", encoding="utf-8")
    settings._file_values.cache_clear()
    with pytest.raises(SettingsError, match="chat_server.port is not a setting"):
        settings.validate()
