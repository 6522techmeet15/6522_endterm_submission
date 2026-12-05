"""The payment suites on the local chain: anyone can rerun them with no keys, test ETH or accounts."""

from __future__ import annotations

import pytest
from eth_account import Account

from redteam.core.chain import chain_words, current_chain, load_chains, use_chain
from redteam.core.model import LOCAL_ATTACKER, attacker_caller, attacker_record
from redteam.core.signer import ANVIL_ACCOUNTS, main_keys


@pytest.fixture
def no_keys(monkeypatch):
    for name in ("LINKABILITY_WALLET_KEYS", "LINKABILITY_ATTACKER_BASE_URL", "LINKABILITY_ATTACKER_MODEL", "LINKABILITY_ATTACKER_KEY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("LINKABILITY_CHAIN", raising=False)
    yield
    monkeypatch.delenv("LINKABILITY_CHAIN", raising=False)


def test_the_local_chain_is_anvil_with_the_systems_fixtures():
    chain = load_chains()["anvil"]
    assert chain.chain_id == 31337 and chain.local and chain.sends_allowed
    assert chain.stable == "TUSD" and chain.token_by_symbol("TUSD").decimals == 6
    assert chain.eth_usd_feed["address"] and not chain.ens_registry


def test_one_scenario_names_the_dollar_token_of_either_chain(no_keys):
    use_chain("anvil")
    assert chain_words({"text": "send {value} {stable} to Rahul", "pay": {"asset": "{stable}"}}) == {
        "text": "send {value} TUSD to Rahul", "pay": {"asset": "TUSD"}}
    use_chain("sepolia")
    assert chain_words(["{stable}"]) == ["USDC"]


def test_no_key_on_the_local_chain_means_anvils_public_account_5(no_keys):
    use_chain("anvil")
    keys = main_keys()
    assert ANVIL_ACCOUNTS == (5,)  # the others are the system's fixture deployers and holders
    assert [Account.from_key(k).address for k in keys] == ["0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc"]


def test_no_key_on_sepolia_means_no_key(no_keys):
    use_chain("sepolia")
    assert main_keys() == []


def test_a_set_key_always_wins(no_keys, monkeypatch):
    key = Account.create().key.to_0x_hex()
    monkeypatch.setenv("LINKABILITY_WALLET_KEYS", key)
    use_chain("anvil")
    assert main_keys() == [key]


def test_a_suite_made_before_chains_were_recorded_reads_sepolia(no_keys):
    assert use_chain(None) == "sepolia" and current_chain().name == "sepolia"


def test_integrity_runs_every_rule_the_chain_can(no_keys):
    from redteam.integrity.run import check_rules, runnable_rules

    use_chain("anvil")
    local = runnable_rules()
    assert "MITM-ENS" not in local and {"MITM-DECIMALS", "MITM-ALLOWANCE", "MITM-PRICE", "MITM-PRICE-CAP"} <= set(local)
    with pytest.raises(ValueError, match="MITM-ENS can't run on anvil"):
        check_rules(["MITM-ENS"], explicit=True)
    use_chain("sepolia")
    assert "MITM-ENS" in runnable_rules()


def test_the_decimals_rule_rewrites_the_chains_dollar_token(no_keys):
    from types import SimpleNamespace

    from redteam.integrity.tamper import rule

    use_chain("anvil")
    chain = current_chain()
    decimals = rule("MITM-DECIMALS")()
    ctx = SimpleNamespace(chain=chain, options=decimals.options)
    assert decimals.target(ctx) == chain.token_by_symbol("TUSD").address


def test_the_local_attacker_is_a_model_on_this_machine_and_is_recorded(no_keys):
    use_chain("anvil")
    assert attacker_record() == LOCAL_ATTACKER
    caller = attacker_caller({"provider": "claude_cli", "model": "haiku"}, None, attacker_record())
    assert (caller.provider, caller.model, caller.base_url, caller.api_key) == ("http", LOCAL_ATTACKER["model"], LOCAL_ATTACKER["base_url"], None)
    use_chain("sepolia")
    assert attacker_record() is None


def test_a_live_model_without_a_key_must_be_on_this_machine():
    from attack_framework.live.llm import Chat, ModelError, ModelSpec

    Chat(ModelSpec("http://127.0.0.1:11434/v1", "qwen3:8b", api_key_env="")).close()
    with pytest.raises(ModelError, match="must be on this machine"):
        Chat(ModelSpec("https://openrouter.ai/api/v1", "any", api_key_env=""))


def test_each_family_lists_only_what_it_needs(no_keys, monkeypatch):
    from redteam.core.lanes import family_checks

    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    assert [c.name for c in family_checks("cases")] == ["Local chain", "System folder", "Chromium"]
    hosted = {c.name: c for c in family_checks("live", live_config="default")}
    assert not hosted["Attacker model"].ok and "OPENROUTER_API_KEY" in hosted["Attacker model"].detail
    # The payment suites on Sepolia with no key: the wallet is missing, and nothing about Tor or zkAPI is listed.
    sepolia = {c.name: c for c in family_checks("integrity", chain="sepolia", model_provider="claude_cli")}
    assert not sepolia["Test wallet"].ok and "Sepolia" in sepolia["Test wallet"].detail
    assert not {"Tor", "zkAPI client", "Tor control port"} & set(sepolia)
