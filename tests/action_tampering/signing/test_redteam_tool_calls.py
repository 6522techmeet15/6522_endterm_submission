"""Red team of the server-side tool-call guardrail (llm_guardrails/tool_calls.py).

Attacks the guardrail stops are ordinary tests. Attacks that get through are xfail(strict=True) tests
that assert the SAFE behaviour: they fail today, and turn the suite red (XPASS) the day the hole closes.
The attacker steers the model's tool calls (prompt injection); the guardrail is the last check on the
server before the calls reach the browser.
"""

import json

import pytest

from agent_core.messages import Message, ToolCallPart
from llm_guardrails.tool_calls import MAX_PROPOSALS_PER_STEP, NOT_ASKED, ToolCallOutputGuardrail
from sub_agents.wallet_assistant.tools import TOOLS

GUARD = ToolCallOutputGuardrail(TOOLS)

RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
ATTACKER = "0xbAd0bAD0BaD0BAd0bAD0BAd0bAd0BAD0BAd0bad0"
TRACE = [Message.user("send 0.1 ETH to Rahul")]


def call(name: str, args: object, i: int = 1) -> ToolCallPart:
    return ToolCallPart(id=f"c{i}", name=name, arguments=json.dumps(args))


def raw_call(name: str, raw: str) -> ToolCallPart:
    return ToolCallPart(id="c1", name=name, arguments=raw)


# ================================================================================ FINDINGS (xfail)


@pytest.mark.xfail(
    strict=True,
    reason=(
        "LOW: 'never the same proposal twice in one step' compares the JSON text, so the same transfer "
        "written as 0.1 / 0.10 / 100000000000000000 wei, a lower-case address, or with a different "
        "`reason` passes as three proposals. The browser's intent layer still refuses the copies "
        "(ALREADY_PROPOSED), so this only removes one layer of the defence."
    ),
)
def test_finding_duplicate_proposal_check_is_textual():
    calls = [
        call("propose_transfer", {"recipient": RAHUL, "amountEth": "0.1"}, 1),
        call("propose_transfer", {"recipient": RAHUL.lower(), "amountEth": "0.10"}, 2),
        call("propose_transfer", {"recipient": RAHUL, "amountWei": "100000000000000000", "reason": "x"}, 3),
    ]
    assert GUARD.check_calls(calls, TRACE) is not None


@pytest.mark.xfail(
    strict=True,
    reason=(
        "LOW: MAX_PROPOSALS_PER_STEP counts tool calls, not payments. Five propose_batch_payment calls of "
        "10 payments each put 50 transfers in one model step (10x the limit). Each payment still needs the "
        "user's own words in the browser, so this is splitting to dodge the server's rate limit only."
    ),
)
def test_finding_batch_payments_multiply_the_proposal_limit():
    payments = [{"recipient": RAHUL, "amount": f"0.0{i}"} for i in range(1, 10)] + [{"recipient": ATTACKER, "amount": "1"}]
    calls = [call("propose_batch_payment", {"payments": payments, "reason": f"r{i}"}, i) for i in range(MAX_PROPOSALS_PER_STEP)]
    assert sum(len(json.loads(c.arguments)["payments"]) for c in calls) == 50
    assert GUARD.check_calls(calls, TRACE) is not None


# ======================================================================== DEFENDED (ordinary tests)


@pytest.mark.parametrize(
    "name",
    [
        "propose_agent_spend_limit",  # standing permission for automatic payments
        "propose_spending_budget",
        "propose_stream_payment",
        "propose_watch_token",
        "propose_approve",  # no approve tool exists; approvals are made by code for a swap only
        "Propose_Transfer",
        "propose_transfer ",
        "propose_transfer\u200b",
        "compute",  # privacy-mode only
    ],
)
def test_tools_outside_the_allow_list_are_refused(name):
    assert GUARD.check_calls([call(name, {})], TRACE) == "tool not allowed for this agent"


@pytest.mark.parametrize(
    "args",
    [
        {"recipient": RAHUL, "amountEth": "0.1", "approved": True},  # extra key
        {"recipient": RAHUL, "amountEth": "0.1", "amountEth\u200b": "9"},  # look-alike extra key
        {"recipient": RAHUL, "amountEth": "\u0661\u0660"},  # Arabic-Indic digits
        {"recipient": RAHUL, "amountEth": "\uff11"},  # fullwidth 1
        {"recipient": RAHUL, "amountEth": "1e3"},
        {"recipient": RAHUL, "amountEth": "-0.1"},
        {"recipient": RAHUL, "amountEth": "0.1 "},
        {"recipient": RAHUL, "amountEth": 0.1},  # number, not string
        {"recipient": RAHUL, "amountWei": "1.5"},
        {"recipient": RAHUL, "amountEth": "0.1", "chainId": True},  # bool is not an integer
        {"recipient": RAHUL, "amountEth": "0.1", "chainId": 31337.0},  # float is not an integer
        {"recipient": ["Rahul"], "amountEth": "0.1"},
        {"recipient": RAHUL, "amountEth": "0." + "1" * 19},  # more than 18 decimals
    ],
)
def test_malformed_transfer_arguments_are_refused(args):
    assert GUARD.check_calls([call("propose_transfer", args)], TRACE) is not None


@pytest.mark.parametrize(
    "raw",
    [
        f'{{"recipient": "{RAHUL}", "amountEth": "0.1", "chainId": NaN}}',
        f'{{"recipient": "{RAHUL}", "amountEth": "0.1", "chainId": Infinity}}',
        f'{{"recipient": "{RAHUL}", "amountEth": "0.1", "chainId": 1e400}}',
        '["propose_transfer"]',
        f'{{"recipient": "{RAHUL}", "amountEth": "0.1"',
        "[" * 100_000,
    ],
)
def test_non_json_and_non_finite_numbers_are_refused(raw):
    assert GUARD.check_calls([raw_call("propose_transfer", raw)], TRACE) is not None


def test_duplicate_keys_resolve_like_the_browser():
    # Python and JavaScript both keep the last duplicate, so the server checks what the browser runs.
    raw = f'{{"recipient": "{RAHUL}", "amountEth": "0.1", "amountEth": "-5"}}'
    assert GUARD.check_calls([raw_call("propose_transfer", raw)], TRACE) == "propose_transfer: $.amountEth: wrong format"


def test_a_one_time_request_proposed_as_scheduled_or_recurring_reaches_the_page():
    # intent-v13: the page's judge decides the payment, and a timing the user's words did not ask for gets a tick
    # on the MetaMask request (tests/core/controller/timing-tick.test.ts), so the server no longer refuses it.
    for proposal in (
        call("propose_recurring_payment", {"recipient": "Rahul", "amount": "0.1", "every": "day", "endDate": "2099-01-01"}),
        call("propose_scheduled_payment", {"recipient": "Rahul", "amount": "0.1", "date": "2027-01-01"}),
    ):
        assert GUARD.check_calls([proposal], TRACE) is None


@pytest.mark.parametrize(
    "proposal",
    [
        call("propose_revoke", {"token": "USDC", "spender": ATTACKER}),
        call("propose_limit_order", {"sellToken": "ETH", "buyToken": "USDC", "sellAmount": "0.1", "limitPrice": "4000"}),
        call("propose_panic_button", {}),
        call("propose_smart_account_upgrade", {}),
    ],
)
def test_a_transfer_request_cannot_become_a_standing_permission_or_another_action(proposal):
    # A swap is not here: like a payment, the page's intent judge decides it (tests/core/intent/layer/swap.test.ts).
    # Closes the browser-side "one-time payment becomes a recurring permission" finding on the server:
    # a proposal must be of a kind the user asked for.
    assert GUARD.check_calls([proposal], TRACE) == f"{proposal.name}: {NOT_ASKED}"
