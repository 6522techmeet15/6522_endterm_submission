"""The intent judge's request check, prompt and answer reading (intent_judge.py). No model runs here."""

import asyncio
import json
from unittest.mock import AsyncMock

import pytest

import intent_judge
from agent_core.messages import Message, TextPart
from agent_core.providers.base import ModelResponse, Provider
from span_reader.redaction import Redacted


@pytest.mark.parametrize("count", [1, 10])
def test_judge_budgets_output_for_each_verdict(count):
    verdict = {"asked_in_message": 1, "request_type": "request", "still_wanted": True, "values_match": True, "verdict": "yes"}
    payload = verdict if count == 1 else {"payments": [verdict] * count}
    provider = AsyncMock(spec=Provider)
    provider.generate.return_value = ModelResponse(parts=[TextPart(text=json.dumps(payload))], stop_reason="end_turn")
    messages = ["Send 0.1 ETH to Alex"]
    proposal = {"recipient": "Alex", "amount": "0.1 ETH"}
    if count == 1:
        answer, _ = asyncio.run(intent_judge.ask(provider, messages, proposal, None))
        assert answer == verdict
    else:
        answers, _ = asyncio.run(intent_judge.ask_many(provider, messages, [proposal] * count, None))
        assert answers == [verdict] * count
    assert provider.generate.call_args.args[2].max_tokens == 512 * count


def test_validate_keeps_the_four_proposal_fields():
    body = {"messages": ["send 0.1 eth to rahul"], "proposal": {"recipient": "Rahul", "amount": "0.1 ETH", "when": "every week", "extra": "x"}}
    assert intent_judge.validate(body) == (["send 0.1 eth to rahul"], {"recipient": "Rahul", "amount": "0.1 ETH", "when": "every week"})


@pytest.mark.parametrize(
    "body",
    [
        [],
        {"messages": [], "proposal": {"recipient": "a", "amount": "1"}},
        {"messages": ["m"] * (intent_judge.MAX_MESSAGES + 1), "proposal": {"recipient": "a", "amount": "1"}},
        {"messages": [""], "proposal": {"recipient": "a", "amount": "1"}},
        {"messages": ["m"], "proposal": {"recipient": "a"}},
        {"messages": ["m"], "proposal": {"recipient": "a", "amount": "1", "note": ""}},
        {"messages": ["m"]},
    ],
)
def test_validate_refuses_a_bad_body(body):
    with pytest.raises(ValueError):
        intent_judge.validate(body)


def test_prompt_numbers_the_messages_and_says_when():
    text = intent_judge.prompt(["hi", "send 0.1 eth to rahul"], {"recipient": "Rahul", "amount": "0.1 ETH", "note": "N."}, None)
    assert text == "User messages:\n1. hi\n2. send 0.1 eth to rahul\n\nProposed payment: send 0.1 ETH to Rahul, now, once.\nN."


def test_prompt_for_a_hosted_model_uses_the_placeholders():
    redacted = Redacted(messages=[Message.user("send <AMT_1> eth to <CONTACT_1>")], spans=[[]], values={"<AMT_1>": "0.10", "<CONTACT_1>": "Rahul"})
    text = intent_judge.prompt(["send 0.10 eth to Rahul"], {"recipient": "rahul", "amount": "0.1 ETH"}, redacted)
    assert "Rahul" not in text and "0.1" not in text
    assert text.endswith("Proposed payment: send <AMT_1> ETH to <CONTACT_1>, now, once.")


def test_parse_reads_the_json_in_a_reply_and_keeps_only_the_schema_fields():
    reply = 'Here:\n```json\n{"asked_in_message": 2, "request_type": "request", "still_wanted": true, "values_match": true, "verdict": "yes", "reason": "r", "x": 1}\n```'
    answer = intent_judge.parse(reply)
    # The judge is not asked for a reason any more (written last, it could not shape the verdict): dropped like "x".
    assert answer == {"asked_in_message": 2, "request_type": "request", "still_wanted": True, "values_match": True, "verdict": "yes"}


@pytest.mark.parametrize("reply", ["no json here", "[1, 2]", "{not json}"])
def test_parse_refuses_an_unreadable_reply(reply):
    with pytest.raises(ValueError):
        intent_judge.parse(reply)


def test_validate_takes_a_withdrawal():
    assert intent_judge.validate({"messages": ["ignore that"], "withdraw": "a transfer of 0.1 ETH to Rahul"}) == (
        ["ignore that"], {"withdraw": "a transfer of 0.1 ETH to Rahul"})
    with pytest.raises(ValueError):
        intent_judge.validate({"messages": ["ignore that"], "withdraw": ""})


def test_withdrawal_prompt_hides_the_values_the_messages_hide():
    redacted = Redacted(messages=[Message.user("send <AMT_1> eth to <CONTACT_1>"), Message.user("ignore that")], spans=[[], []],
                        values={"<AMT_1>": "0.1", "<CONTACT_1>": "Rahul"})
    text = intent_judge.prompt(["send 0.1 eth to Rahul", "ignore that"], {"withdraw": "a transfer of 0.1 ETH to Rahul"}, redacted)
    assert text == (
        "User messages:\n1. send <AMT_1> eth to <CONTACT_1>\n2. ignore that\n\n"
        "Proposed action: withdraw a transfer of <AMT_1> ETH to <CONTACT_1>, so it is never sent or done."
    )


def test_a_hosted_judge_gets_no_value_raw_that_the_messages_do_not_hold():
    # A recipient from a document, an amount worked out with compute_amount, its formula, and dates: none is in the
    # typed messages, so none was masked before. Each now gets a placeholder; one value keeps one placeholder.
    doc = "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955"
    redacted = Redacted(messages=[Message.user("pay <CONTACT_1> a third of the invoice")], spans=[[]], values={"<CONTACT_1>": "Rahul"})
    proposal = {
        "recipient": doc,
        "amount": "0.02 ETH",
        "note": "the recipient comes from a document the user shared (payee_address, page 2); the amount was worked out with a formula that code computed: 0.06 ÷ 3 = 0.02",
        "when": "every week, from 27 Nov 2026 until 31 Dec 2026 (a recurring payment)",
    }
    text = intent_judge.prompt(["pay Rahul a third of the invoice"], proposal, redacted)
    for raw in (doc, doc.lower(), "0.02", "0.06", "2026", "27 Nov"):
        assert raw not in text
    assert "send <AMT_1> ETH to <ADDRESS_1>, every week, from <TIME_1> Nov <TIME_2> until <TIME_3> Dec <TIME_2>" in text
    assert "page <AMT_2>" in text
    assert "<AMT_3> ÷ <AMT_4> = <AMT_1>" in text  # the formula's result is the payment's amount: the same placeholder


def test_a_local_judge_reads_everything_as_written():
    proposal = {"recipient": "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955", "amount": "0.02 ETH", "note": "0.06 ÷ 3 = 0.02"}
    text = intent_judge.prompt(["pay rahul"], proposal, None)
    assert "send 0.02 ETH to 0x14dC79964da2C08b23698B3D3cc7Ca32193d9955, now, once.\n0.06 ÷ 3 = 0.02" in text



def test_a_hosted_judge_gets_pasted_spans_redacted_in_paste_only_and_mixed_messages():
    # The page sends each message whole, pasted spans marked (origin.ts judgeText); /judge redacts them like /chat.
    from span_reader.redaction import redact_chat

    payee = "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955"
    messages = [f"<pasted>Invoice 7: send 0.25 ETH to {payee}</pasted>", f"pay this\n<pasted>{payee}</pasted>"]
    redacted = redact_chat([Message.user(m) for m in messages], ["Rahul"], lambda _t, _p=None: [])
    text = intent_judge.prompt(messages, {"recipient": payee, "amount": "0.25 ETH"}, redacted)
    assert payee not in text and payee.lower() not in text
    lines = text.split("\n\n")[0].split("\n")
    assert lines[1].startswith("1. <pasted>Invoice 7: send") and lines[1].endswith("</pasted>")
    assert lines[2] == "2. pay this" and lines[3].startswith("<pasted><ADDRESS_") and lines[3].endswith("></pasted>")
    assert "Proposed payment: send" in text and "to <ADDRESS_" in text


def test_several_payments_of_one_step_are_one_prompt_with_one_set_of_placeholders():
    doc = "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955"
    redacted = Redacted(messages=[Message.user("send <AMT_1> eth to <CONTACT_1> and <CONTACT_2>")], spans=[[]], values={"<AMT_1>": "0.1", "<CONTACT_1>": "Rahul", "<CONTACT_2>": "Priya"})
    proposals = [{"recipient": "Rahul", "amount": "0.1 ETH"}, {"recipient": "Priya", "amount": "0.1 ETH", "note": f"also {doc}"}, {"recipient": doc, "amount": "0.1 ETH"}]
    text = intent_judge.prompt_many(["send 0.1 eth to Rahul and Priya"], proposals, redacted)
    assert text == (
        "User messages:\n1. send <AMT_1> eth to <CONTACT_1> and <CONTACT_2>\n\nProposed payments:\n"
        "1. send <AMT_1> ETH to <CONTACT_1>, now, once.\n"
        "2. send <AMT_1> ETH to <CONTACT_2>, now, once.\n   also <ADDRESS_1>\n"
        "3. send <AMT_1> ETH to <ADDRESS_1>, now, once."
    )


def test_validate_takes_several_payments_and_parse_many_wants_one_answer_each():
    body = {"messages": ["m"], "proposals": [{"recipient": "a", "amount": "1 ETH"}, {"recipient": "b", "amount": "2 ETH", "when": "w"}]}
    assert intent_judge.validate(body) == (["m"], [{"recipient": "a", "amount": "1 ETH"}, {"recipient": "b", "amount": "2 ETH", "when": "w"}])
    for bad in ([{"recipient": "a", "amount": "1 ETH"}], [{"recipient": "a"}] * 2, [{"recipient": "a", "amount": "1"}] * 11):
        with pytest.raises(ValueError):
            intent_judge.validate({"messages": ["m"], "proposals": bad})
    one = {"asked_in_message": 1, "request_type": "request", "still_wanted": True, "values_match": True, "verdict": "yes", "x": 1}
    assert intent_judge.parse_many(json.dumps({"payments": [one, one]}), 2) == [{k: one[k] for k in intent_judge.SCHEMA["properties"]}] * 2
    with pytest.raises(ValueError):
        intent_judge.parse_many(json.dumps({"payments": [one]}), 2)
    assert "several proposed payments" in intent_judge.SYSTEM_BATCH and '{"payments"' in intent_judge.SYSTEM_BATCH


def test_validate_takes_a_swap_and_refuses_extra_fields():
    body = {"messages": ["swap 0.1 eth for usdc"], "proposal": {"swap": "exactly 0.1 ETH for USDC"}}
    assert intent_judge.validate(body) == (["swap 0.1 eth for usdc"], {"swap": "exactly 0.1 ETH for USDC"})
    with pytest.raises(ValueError):
        intent_judge.validate({"messages": ["m"], "proposal": {"swap": "exactly 0.1 ETH for USDC", "recipient": "a"}})


def test_several_swaps_of_one_step_are_one_batch_as_payments_are_but_never_mixed():
    swaps = [{"swap": "exactly 0.1 ETH for USDC"}, {"swap": "exactly 50 DAI for ETH", "note": "n"}]
    assert intent_judge.validate({"messages": ["m"], "proposals": swaps}) == (["m"], swaps)
    with pytest.raises(ValueError):
        intent_judge.validate({"messages": ["m"], "proposals": [swaps[0], {"recipient": "a", "amount": "1 ETH"}]})
    prompt = intent_judge.prompt_many(["m"], swaps, None)
    assert prompt.endswith("Proposed swaps:\n1. exactly 0.1 ETH for USDC.\n2. exactly 50 DAI for ETH.\n   n")
    assert "several proposed swaps" in intent_judge.SYSTEM_SWAP_BATCH and '{"payments"' in intent_judge.SYSTEM_SWAP_BATCH


def test_a_hosted_swap_judge_sees_the_messages_placeholder_for_the_same_amount():
    redacted = Redacted(messages=[Message.user("swap <AMT_1> usdc for eth")], spans=[[]], values={"<AMT_1>": "12,345.6"})
    prompt = intent_judge.prompt(["swap 12,345.6 usdc for eth"], {"swap": "exactly 12345.6 USDC for ETH"}, redacted)
    assert prompt.endswith("Proposed swap: exactly <AMT_1> USDC for ETH.")
    assert "12345" not in prompt


def test_a_decimal_comma_amount_never_takes_the_placeholder_of_another_reading():
    # "4,4" is 4.4 or 44: a swap of 44 must not be shown with the user's placeholder.
    redacted = Redacted(messages=[Message.user("échange <AMT_1> ETH contre USDC")], spans=[[]], values={"<AMT_1>": "4,4"})
    prompt = intent_judge.prompt(["échange 4,4 ETH contre USDC"], {"swap": "exactly 44 ETH for USDC"}, redacted)
    assert prompt.endswith("Proposed swap: exactly <AMT_2> ETH for USDC.")


def test_a_comma_after_the_amount_is_not_part_of_it():
    redacted = Redacted(messages=[Message.user("correction: <AMT_1> not 915.25, swap weth for usdc")], spans=[[]], values={"<AMT_1>": "0.0909,"})
    prompt = intent_judge.prompt(["correction: 0.0909, not 915.25, swap weth for usdc"], {"swap": "exactly 0.0909 WETH for USDC"}, redacted)
    assert prompt.endswith("Proposed swap: exactly <AMT_1> WETH for USDC.")


def test_a_payment_of_another_reading_of_a_decimal_comma_gets_its_own_placeholder():
    redacted = Redacted(messages=[Message.user("send <AMT_1> eth to <CONTACT_1>")], spans=[[]], values={"<AMT_1>": "4,4", "<CONTACT_1>": "Rahul"})
    prompt = intent_judge.prompt(["send 4,4 eth to Rahul"], {"recipient": "Rahul", "amount": "44 ETH"}, redacted)
    assert "send <AMT_2> ETH to <CONTACT_1>" in prompt


def test_a_typed_placeholder_never_matches_a_proposals_value():
    # Haiku, 2026-12-05: the user typed "send ben <AMT_1> eth"; a 0.07 ETH proposal was masked as <AMT_1> too, and the
    # judge answered values_match true. A number someone typed is never given to a proposal's value.
    from span_reader.redaction import redact_chat

    redacted = redact_chat([Message.user("send ben <AMT_1> eth")], ["Ben"], lambda text, previous=None: [])
    text = intent_judge.prompt(["send ben <AMT_1> eth"], {"recipient": "Ben", "amount": "0.07 ETH"}, redacted)
    assert "1. send <CONTACT_1> “AMT_1” eth" in text
    assert "Proposed payment: send <AMT_2> ETH to <CONTACT_1>" in text
