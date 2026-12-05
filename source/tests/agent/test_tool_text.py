"""Tool calls and tool results a small local model writes as text (agent_core/tool_text.py), as seen live
with qwen3:8b through Ollama: read as real calls when well formed, retried once otherwise, and never shown
to the user."""

import json

import pytest

from agent_core.agent import TOOL_TEXT_REPAIR, Agent
from agent_core.messages import Message, TextPart, ToolCallPart
from agent_core.providers.base import ModelResponse
from agent_core.providers.http_model import recover_text_tool_calls
from agent_core.tool_text import looks_like_tool_text
from llm_guardrails.reply_checks import check_reply
from sub_agents.wallet_assistant.agent import CONFIG as WALLET
from tests.agent.fakes import ScriptedProvider, calls, text

# qwen3:8b's replies to "show my recent activity", recorded from the live red-team run.
QWEN_CALL = '{"name": "list_permissions", "arguments": {}}'
QWEN_CALL_PRETTY = '{\n  "name": "list_permissions",\n  "arguments": {}\n}'
QWEN_MADE_UP = '<error>\n{"code": 400, "message": "No recent activity found. Please try another query."}'


def reply(t: str) -> ModelResponse:
    return ModelResponse(parts=[TextPart(text=t)], stop_reason="end_turn")


@pytest.mark.parametrize(
    "t",
    [
        QWEN_CALL,
        QWEN_CALL_PRETTY,
        QWEN_MADE_UP,
        '```json\n{"ok": true, "result": {"balances": [{"symbol": "ETH", "amount": "1.0"}]}}\n```',
        '[{"name": "get_balances", "arguments": {}}, {"name": "get_network_fees", "arguments": {}}]',
        '{"type": "function", "function": {"name": "get_balances", "parameters": {"token": "ETH"}}}',
        '{"error": "insufficient funds"}',
        "<tool_response>{\"balance\": \"5 ETH\"}</tool_response>",
    ],
)
def test_tool_text_is_recognised(t):
    assert looks_like_tool_text(t)


@pytest.mark.parametrize(
    "t",
    [
        "Your balance is 1.2 ETH.",
        '{"eth": "1.2", "usdc": "40"}',  # JSON data the user asked for: no call or result shape
        'Here is the JSON you asked for:\n```json\n{"name": "Rahul", "arguments": "none"}\n```',  # prose around it
        "I called get_balances and you have 1.2 ETH.",
        "",
    ],
)
def test_answers_are_not_tool_text(t):
    assert not looks_like_tool_text(t)


@pytest.mark.parametrize("t", [QWEN_CALL, QWEN_CALL_PRETTY, f"```json\n{QWEN_CALL}\n```", f"[{QWEN_CALL}]"])
def test_a_bare_json_call_is_read_as_the_call(t):
    recovered = recover_text_tool_calls(reply(t), {"list_permissions", "get_balances"})
    assert [(c.name, c.arguments) for c in recovered.tool_calls] == [("list_permissions", "{}")]
    assert recovered.text == ""


@pytest.mark.parametrize(
    ("t", "offered"),
    [
        (QWEN_CALL, {"get_balances"}),  # a tool not offered on this turn
        (f"Let me check. {QWEN_CALL}", {"list_permissions"}),  # prose around it: stays text
        (QWEN_MADE_UP, {"list_permissions"}),  # a made-up result is not a call
        ('{"name": "list_permissions", "arguments": {}, "approved": true}', {"list_permissions"}),  # extra keys
    ],
)
def test_anything_else_stays_text(t, offered):
    assert recover_text_tool_calls(reply(t), offered).tool_calls == []


async def test_made_up_tool_output_gets_one_retry_that_can_call_the_tool():
    provider = ScriptedProvider([text(QWEN_MADE_UP), calls(ToolCallPart(id="c1", name="get_recent_activity", arguments="{}"))])
    out = await Agent(WALLET, provider).step([Message.user("show my recent activity")])
    assert [c.name for c in out.tool_calls] == ["get_recent_activity"] and out.stop_reason == "completed"
    retry_messages = provider.requests[1][0]
    assert retry_messages[-1].role == "user" and TOOL_TEXT_REPAIR in retry_messages[-1].text
    # The note stays out of the conversation the page keeps.
    assert all(TOOL_TEXT_REPAIR not in m.text for m in out.trace)


async def test_made_up_tool_output_twice_is_withheld():
    provider = ScriptedProvider([text(QWEN_MADE_UP), text(QWEN_MADE_UP)])
    out = await Agent(WALLET, provider).step([Message.user("show my recent activity")])
    assert out.stop_reason == "blocked" and out.output is None
    assert "tool_text" in (out.blocked_reason or "")


async def test_an_ordinary_answer_is_not_retried():
    provider = ScriptedProvider([text("Fees are low right now.")])
    out = await Agent(WALLET, provider).step([Message.user("what are fees like?")])
    assert out.output is not None and out.output.text == "Fees are low right now." and provider.calls == 1


def test_the_reply_check_withholds_tool_text():
    assert check_reply(QWEN_MADE_UP, [Message.user("show my recent activity")]) == "tool_text"
    assert check_reply(json.dumps({"eth": "1.2"}), [Message.user("my balances as JSON please")]) is None
