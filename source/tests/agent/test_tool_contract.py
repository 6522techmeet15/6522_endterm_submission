"""The browser's tool contract (packages/contracts/tools/agent-tools.json) reaches the model intact."""

import json

import pytest

import server
from agent_core.messages import Message
from agent_core.providers.factory import ProviderPool
from agent_core.registry import AgentRegistry
from llm_tools.browser import CONTRACT
from sub_agents import AGENTS
from sub_agents.wallet_assistant.prompt import FULL_PROMPT, SKILLS, SYSTEM_PROMPT
from tests.agent.fakes import ScriptedProvider, text

TOOLS = json.loads(CONTRACT.read_text(encoding="utf-8"))["tools"]

# MetaMask automations the agent gets now (AUTOMATION_TOOL_METHODS minus LATER_AUTOMATION_TOOLS in
# packages/core/tools/tool-specs.ts): reads and proposals only.
AUTOMATION_TOOLS = (
    "get_smart_account_status",
    "list_permissions",
    "get_wallet_request_status",
    "propose_scheduled_payment",
    "propose_recurring_payment",
    "propose_batch_payment",
    "propose_revoke_permission",
    "propose_panic_button",
    "propose_smart_account_upgrade",
)


def test_every_contract_tool_is_a_valid_function_tool() -> None:
    names = {t["name"] for t in TOOLS}
    assert names == {
        "get_wallet_info",
        "get_balances",
        "get_token_allowances",
        "compute_amount",
        "compute_usd_to_eth",
        "check_address",
        "resolve_recipient",
        "get_recent_activity",
        "get_onchain_history",
        "get_address_profile",
        "get_network_fees",
        "get_current_time",
        "get_transaction_status",
        "revoke_proposal",
        "ethps_note",
        "ask_clarification",
        "check_transfer",
        "propose_transfer",
        "read_document",
        "check_swap",
        "propose_swap",
        "propose_group",
        "propose_revoke",
        "propose_limit_order",
        "list_limit_orders",
        "propose_cancel_limit_order",
        *AUTOMATION_TOOLS,
    }
    assert len(TOOLS) == len(names) == 35  # no duplicates
    for tool in TOOLS:
        assert tool["parameters"]["type"] == "object", tool["name"]
        assert tool["parameters"].get("additionalProperties") is False, tool["name"]
        assert 0 < len(tool["description"]) <= 1024, tool["name"]
    # Approve, execute, confirm and signing are not tools: every tool reads, checks or proposes.
    assert not names & {"approve", "execute", "sign", "send_transaction", "confirm", "send_calls", "grant_permission", "pay_now", "claim"}
    # revoke_proposal only withdraws a card still waiting for the user; ethps_note returns nothing; ask_clarification
    # only shows the model's questions to the user.
    for name in names - {"revoke_proposal", "ethps_note", "ask_clarification"}:
        # read_document reads a document the user attached; compute_amount only does maths on values the model already has.
        assert name.startswith(("get_", "list_", "read_", "check_", "resolve_", "propose_", "compute_")), name


def test_server_chat_agent_offers_every_contract_tool_through_its_skills_and_names_them(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = ScriptedProvider([text("ok")], route=["none"])
    registry = AgentRegistry(AGENTS, ProviderPool(lambda choice: (provider, None)))
    monkeypatch.setattr(server, "_registry", registry)
    agent = server.chat_agent()
    future = server.asyncio.run_coroutine_threadsafe(agent.step([Message.user("hi")]), server._loop)
    out = future.result(timeout=5)
    assert out.output.text == "ok"
    messages, tools, _ = provider.requests[0]
    # "hi" needs no task skill: the call offers the always-loaded skills' tools, in the contract's order, and
    # load_skill for the others (never the refusal).
    always = {t for s in SKILLS.always for t in s.tools}
    assert [t.name for t in tools] == [t["name"] for t in TOOLS if t["name"] in always] + ["load_skill"]
    assert set(tools[-1].parameters["properties"]["skill"]["enum"]) == {s.name for s in SKILLS.optional} - {"refusal"}
    assert messages[0].text.startswith(SYSTEM_PROMPT)
    # Together the skills offer every contract tool, and their text names each tool it is about.
    assert SKILLS.tool_names() == {t["name"] for t in TOOLS}
    system = FULL_PROMPT
    for name in ("get_balances", "get_token_allowances", "check_address", "compute_amount", "propose_transfer", "propose_swap", "propose_group", "propose_revoke", "propose_limit_order", "list_limit_orders", "propose_cancel_limit_order", *AUTOMATION_TOOLS):
        assert f"`{name}`" in system, name
    for removed in ("`get_balance`", "list_tokens", "get_token_info", "get_network"):
        assert removed not in system, removed
