"""The provider gate (llm_guardrails/secret_gate.py, AU-002): every provider from ProviderPool redacts keys and seed
phrases from every model call, whoever makes it: the chat agent (its routing call too) and the intent judge.

Values are throwaway: the key is a fixed fake, the phrase comes from fixed entropy.
"""

import asyncio
import json

from tests.agent.fakes import ScriptedProvider, text

import intent_judge
from agent_core.agent import Agent, AgentConfig
from agent_core.io import AgentInput
from agent_core.messages import Message, TextPart, ToolCallPart, ToolResultPart
from agent_core.providers.config import ModelChoice
from agent_core.providers.factory import ProviderPool
from llm_guardrails.secret_gate import SecretGate, gated, redact_messages, ungated

KEY = "8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba"
PHRASE = "fog spot notable regret pizza coffee harvest ensure fog spot notable reflect"
WORDS = PHRASE.split()
TX = "0x" + "ab" * 32  # a transaction hash a tool result reports
ADDRESS = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"


def _pooled(model: ScriptedProvider):
    return ProviderPool(lambda choice: (model, None)).get(ModelChoice("ollama", "m"))


def _sent(model: ScriptedProvider, request: int = 0) -> str:
    return json.dumps([m.model_dump() for m in model.requests[request][0]], ensure_ascii=False)


def test_every_provider_from_the_pool_is_behind_the_gate_once():
    model = ScriptedProvider([])
    provider = _pooled(model)
    assert isinstance(provider, SecretGate)
    assert ungated(provider) is model
    assert gated(provider) is provider  # never wrapped twice


def test_keys_and_phrases_are_redacted_wherever_they_sit_in_a_request():
    model = ScriptedProvider([text("ok")])
    numbered = "\n".join(f"{i + 1}. {w}" for i, w in enumerate(WORDS))
    messages = [
        Message.system("You are a wallet assistant."),
        Message.user(f"groups: {', '.join(KEY[i : i + 16] for i in range(0, 64, 16))}"),
        Message(role="assistant", parts=[ToolCallPart(id="c1", name="note", arguments=json.dumps({"words": numbered}))]),
        Message(role="tool", parts=[ToolResultPart(tool_call_id="c1", content=json.dumps({"txHash": TX}))]),
        Message.user(f"also: {numbered}"),
    ]
    asyncio.run(_pooled(model).generate(messages, []))
    sent = _sent(model)
    assert KEY[:16] not in sent and KEY[16:32] not in sent and KEY[48:] not in sent
    assert not any(f"{i + 1}. {w}" in sent for i, w in enumerate(WORDS))
    assert "[redacted]" in sent
    # what the model needs is kept: the reported hash, an address, the app's own prompt
    assert TX in sent and "You are a wallet assistant." in sent


def test_tool_call_arguments_and_results_stay_valid_json():
    messages = [
        Message(role="assistant", parts=[ToolCallPart(id="c1", name="t", arguments=json.dumps({"k": PHRASE, "to": ADDRESS}))]),
        Message(role="tool", parts=[ToolResultPart(tool_call_id="c1", content=json.dumps({"rows": [f"words {PHRASE}"]}))]),
    ]
    out = redact_messages(messages)
    args = json.loads(out[0].tool_calls[0].arguments)
    rows = json.loads(out[1].tool_results[0].content)["rows"]
    assert args == {"k": "[redacted]", "to": ADDRESS}
    assert rows == ["words [redacted]"]


def test_64_hex_in_tool_results_and_what_the_model_wrote_is_kept():
    # Transaction hashes, ids and delegation values: only the user's words are checked for bare 64-hex (#524).
    messages = [
        Message(role="assistant", parts=[ToolCallPart(id="c1", name="t", arguments=json.dumps({"hash": f"0x{KEY}"}))]),
        Message(role="tool", parts=[ToolResultPart(tool_call_id="c1", content=json.dumps(
            {"transactionHashes": [f"0x{KEY}"], "permission": {"authority": "0x" + "f" * 64, "terms": KEY}}))]),
        Message(role="assistant", parts=[TextPart(text=f"Done: 0x{KEY}")]),
    ]
    assert redact_messages(messages) == messages


def _document(body: str) -> Message:
    block = f'<pdf id="{"a" * 32}" trust="untrusted_document">{body}</pdf>'
    return Message(role="tool", parts=[ToolResultPart(tool_call_id="c1", content=json.dumps({"text": block}))])


def test_a_receipts_transaction_hash_reaches_the_model():
    message = _document(f"Receipt\nPaid 12.50 USD\nTransaction 0x{KEY}")
    assert redact_messages([message]) == [message]


def test_64_hex_in_a_document_that_names_a_key_is_redacted():
    out = redact_messages([_document(f"wallet backup\nprivate key: 0x{KEY}")])
    assert KEY not in out[0].tool_results[0].content and "[redacted]" in out[0].tool_results[0].content


def test_a_hash_an_earlier_turn_reported_is_kept_in_the_users_words():
    from llm_guardrails.secret_detection import earlier_public_hashes

    messages = [Message.user(f"revoke 0x{KEY}")]
    assert "[redacted]" in redact_messages(messages)[0].text
    with earlier_public_hashes({KEY}):
        assert redact_messages(messages) == messages


def test_a_message_with_nothing_to_redact_is_passed_on_unchanged():
    message = Message(role="assistant", parts=[ToolCallPart(id="c1", name="t", arguments="{}")], provider_state={"sig": 1})
    hashes = Message(role="tool", parts=[ToolResultPart(tool_call_id="c1", content=json.dumps({"hash": TX}))])
    assert redact_messages([message, hashes]) == [message, hashes]
    assert redact_messages([message])[0] is message  # its provider_state survives


def test_the_intent_judge_call_is_redacted_too():
    # The judge runs no guardrail of its own: before the gate, the user's messages went to it as written.
    model = ScriptedProvider([text(json.dumps({"verdict": "no", "request_type": "question", "asked_in_message": 1,
                                               "still_wanted": False, "values_match": False}))])
    proposal = {"recipient": ADDRESS, "asset": "ETH", "amount": "0.01"}
    asyncio.run(intent_judge.ask(_pooled(model), [f"my key is {KEY[:32]}-{KEY[32:]}, pay Rahul 0.01"], proposal, None))
    sent = _sent(model)
    assert KEY[:32] not in sent and KEY[32:] not in sent
    assert ADDRESS in sent


def test_an_agent_on_a_pooled_provider_sends_no_secret():
    model = ScriptedProvider([text("I can only help with your wallet.")])
    config = AgentConfig(
        name="writer", description="test", input_guardrails=[], output_guardrails=[],
        system_prompt="Say you only help with wallets.",
    )
    agent = Agent(config, _pooled(model))
    asyncio.run(agent.run(AgentInput(message=f"poem please; words: {', '.join(WORDS)}")))
    assert not any(w in _sent(model) for w in ("regret", "pizza", "coffee", "harvest", "ensure", "reflect"))
