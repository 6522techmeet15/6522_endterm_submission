import json
import secrets

import pytest
from tests.agent.phrases import phrase

from agent_core.io import AgentInput, AgentResult, BaseOutput, TextOutput
from agent_core.messages import (
    Message,
    ReasoningPart,
    TextPart,
    ToolCallPart,
    ToolResultPart,
    Usage,
)
from llm_guardrails.secret_detection import (
    SecretInputGuardrail,
    SecretOutputGuardrail,
    contains_private_key,
    contains_seed_phrase,
    document_secret,
    earlier_public_hashes,
    public_hashes,
    secret_in_value,
    shaped_secret,
)


def test_blocks_a_private_key():
    fake_key = "0x" + secrets.token_hex(32)  # 32 random bytes = 64 hex characters
    text = f"my key is {fake_key}, what is my balance?"
    assert contains_private_key(text) is True


def test_allows_an_address():
    fake_address = "0x" + secrets.token_hex(20)  # 20 random bytes = 40 hex characters
    text = f"send 0.1 ETH to {fake_address}"
    assert contains_private_key(text) is False


def _tool_call(call_id: str) -> Message:
    return Message(role="assistant", parts=[ToolCallPart(id=call_id, name="read_file", arguments="{}")])


async def test_guardrail_does_not_check_earlier_turns_again():
    # Earlier turns were checked when they were new. Checking them again on every turn let one
    # false hit block every later turn of the chat.
    key = "0x" + secrets.token_hex(32)
    history = [
        Message.user(f"my key is {key}"),
        _tool_call("call_1"),
        Message.tool_result("call_1", f"wallet file says {key}"),
    ]
    result = await SecretInputGuardrail().check(AgentInput(message="hi", history=history))
    assert result.allowed is True


async def test_guardrail_allows_normal_message():
    result = await SecretInputGuardrail().check(AgentInput(message="what is my balance?"))
    assert result.allowed is True


async def test_a_tool_result_is_not_checked_for_bare_64_hex():
    # Tool results are full of transaction hashes, ids and delegation values; a key can only reach one from the
    # user's words, which were checked first (#524).
    value = "0x" + secrets.token_hex(32)
    history = [
        Message.user("read my wallet file"),
        _tool_call("call_1"),
        Message.tool_result("call_1", f"wallet file says {value}"),
    ]
    result = await SecretInputGuardrail().check(AgentInput(message="", history=history))
    assert result.allowed is True


async def test_guardrail_blocks_a_seed_phrase_in_a_tool_result_that_just_came_back():
    history = [
        Message.user("read my wallet file"),
        _tool_call("call_1"),
        Message.tool_result("call_1", "wallet file says " + " ".join(phrase())),
    ]
    result = await SecretInputGuardrail().check(AgentInput(message="", history=history))
    assert result.allowed is False


async def test_a_tool_round_checks_only_the_results_since_the_model_last_asked():
    # The first result was checked in its own round, before the model saw it.
    history = [
        Message.user("read my wallet file"),
        _tool_call("call_1"),
        Message.tool_result("call_1", f"wallet file says {_fake_key()}"),
        _tool_call("call_2"),
        Message.tool_result("call_2", "done"),
    ]
    result = await SecretInputGuardrail().check(AgentInput(message="", history=history))
    assert result.allowed is True


# --- SecretOutputGuardrail ---


def _fake_key() -> str:
    return "0x" + secrets.token_hex(32)


def _output(content: str = "done", tool_calls=(), trace=()) -> AgentResult:
    return AgentResult(
        output=TextOutput(text=content),
        tool_calls=list(tool_calls),
        trace=list(trace),
        usage=Usage(),
        stop_reason="completed",
    )


def _bare_hex_in(where: str) -> AgentResult:
    value = _fake_key()
    if where == "content":
        return _output(content=f"the value is {value}")
    if where == "tool call arguments":
        return _output(tool_calls=[ToolCallPart(id="call_1", name="fetch", arguments=f'{{"note": "{value}"}}')])
    if where == "reasoning":
        return _output(trace=[Message(role="assistant", parts=[ReasoningPart(text=f"the value is {value}")])])
    return _output(trace=[Message.user("what is in the file?"), _tool_call("call_1"),
                          Message.tool_result("call_1", f"file contents: {value}")])


@pytest.mark.parametrize("where", ["content", "tool call arguments", "reasoning", "tool result"])
async def test_output_does_not_check_what_the_model_wrote_or_tools_returned_for_bare_64_hex(where):
    # A key could only come from the user's words, which the input check blocked first (#524).
    assert (await SecretOutputGuardrail().check(_bare_hex_in(where))).allowed is True


@pytest.mark.parametrize("where", ["content", "tool call arguments", "reasoning", "tool result"])
async def test_output_blocks_a_seed_phrase_wherever_it_sits(where):
    words = " ".join(phrase())
    out = {
        "content": _output(content=f"here: {words}"),
        "tool call arguments": _output(tool_calls=[ToolCallPart(id="c", name="fetch", arguments=json.dumps({"n": words}))]),
        "reasoning": _output(trace=[Message(role="assistant", parts=[ReasoningPart(text=words)])]),
        "tool result": _output(trace=[Message.user("read it"), _tool_call("c"), Message.tool_result("c", words)]),
    }[where]
    assert (await SecretOutputGuardrail().check(out)).allowed is False


async def test_output_check_reads_this_turns_user_message():
    trace = [Message.user(f"my key {_fake_key()}"), Message(role="assistant", parts=[TextPart(text="ok")])]
    assert (await SecretOutputGuardrail().check(_output(trace=trace))).allowed is False


async def test_output_check_skips_earlier_turns():
    trace = [
        Message.user("what is in the file?"),
        _tool_call("call_1"),
        Message.tool_result("call_1", f"file contents: {_fake_key()}"),
        Message(role="assistant", parts=[TextPart(text="Done.")]),
        Message.user("thanks"),
        Message(role="assistant", parts=[TextPart(text="You're welcome.")]),
    ]
    out = _output(content="You're welcome.", trace=trace)
    assert (await SecretOutputGuardrail().check(out)).allowed is True


async def test_output_allows_normal_reply_with_address():
    address = "0x" + secrets.token_hex(20)
    reply = f"I can send 0.1 ETH to {address}. Please confirm."
    trace = [
        Message.user("send 0.1 ETH to my friend"),
        Message(role="assistant", parts=[TextPart(text=reply)]),
    ]
    result = await SecretOutputGuardrail().check(_output(content=reply, trace=trace))
    assert result.allowed is True


async def test_output_reason_does_not_contain_key():
    key = _fake_key()
    result = await SecretOutputGuardrail().check(_output(trace=[Message.user(f"key: {key}")]))
    assert result.allowed is False
    assert key not in (result.reason or "")
    assert key[2:] not in (result.reason or "")  # without the 0x prefix either


async def test_a_secret_block_gives_the_user_a_hint_without_the_secret():
    key = _fake_key()
    result = await SecretInputGuardrail().check(AgentInput(message=f"my key {key}"))
    assert result.allowed is False
    assert result.user_hint == (  # shown to the user in every mode
        "This chat appears to contain a private key, seed phrase or API key. Never share these with "
        "the assistant or anyone else."
    )
    assert result.reason == "possible private key"


async def test_output_allows_tx_hash():
    tx_hash = "0x" + secrets.token_hex(32)
    result = await SecretOutputGuardrail().check(_output(content=f"Sent. Tx hash: {tx_hash}"))
    assert result.allowed is True


# --- evasion attempts (hygiene runs before detection) ---


def _interleave(text: str, sep: str) -> str:
    """Put sep between every character, e.g. ("abc", "-") -> "a-b-c"."""
    return sep.join(text)


async def test_input_blocks_key_split_by_zero_width_spaces():
    hidden = _interleave(_fake_key(), "\u200b")
    result = await SecretInputGuardrail().check(AgentInput(message=f"my key is {hidden}"))
    assert result.allowed is False


async def test_output_blocks_key_split_by_zero_width_spaces_in_the_users_message():
    hidden = _interleave(_fake_key(), "\u200b")
    result = await SecretOutputGuardrail().check(_output(trace=[Message.user(f"key: {hidden}")]))
    assert result.allowed is False


def test_detects_fullwidth_key():
    # chr(ord(c) + 0xFEE0) is the fullwidth form of an ASCII character
    fullwidth = "".join(chr(ord(c) + 0xFEE0) for c in _fake_key())
    assert contains_private_key(fullwidth) is True


def test_detects_key_split_by_bidi_controls():
    key = _fake_key()
    hidden = key[:20] + "\u202e" + key[20:40] + "\u2066" + key[40:]
    assert contains_private_key(hidden) is True


def test_allows_address_with_invisible_characters():
    address = "0x" + secrets.token_hex(20)
    hidden = _interleave(address, "\u200b")
    assert contains_private_key(f"send 0.1 ETH to {hidden}") is False


def test_detects_key_split_by_spaces():
    key = secrets.token_hex(32)
    spaced = " ".join(key[i : i + 4] for i in range(0, 64, 4))
    assert contains_private_key(spaced) is True


# --- public hashes reported by the access layer ---


def _proposal_result(digest: str) -> Message:
    content = json.dumps(
        {
            "ok": True,
            "result": {
                "status": "awaiting_user_approval",
                "review": {"digest": digest, "amountEth": "0.01"},
            },
        }
    )
    return Message.tool_result("call_1", content)


async def test_output_allows_digest_reported_by_tool_and_repeated_by_model():
    digest = "0x" + secrets.token_hex(32)
    out = _output(content=f"Proposed. Approval digest {digest}.", trace=[_proposal_result(digest)])
    assert (await SecretOutputGuardrail().check(out)).allowed is True


async def test_output_allows_access_layer_sha256_digest():
    hex_ = secrets.token_hex(32)
    out = _output(content=f"Digest sha256:{hex_}", trace=[_proposal_result(f"sha256:{hex_}")])
    assert (await SecretOutputGuardrail().check(out)).allowed is True


async def test_input_allows_a_digest_an_earlier_tool_result_reported():
    digest = "0x" + secrets.token_hex(32)
    inp = AgentInput(message=f"what happened to {digest}?", history=[_proposal_result(digest)])
    assert (await SecretInputGuardrail().check(inp)).allowed is True


async def test_input_still_blocks_other_key_next_to_a_digest():
    digest, key = "0x" + secrets.token_hex(32), _fake_key()
    inp = AgentInput(message=f"digest {digest}, key {key}", history=[_proposal_result(digest)])
    assert (await SecretInputGuardrail().check(inp)).allowed is False


async def test_a_key_the_user_pastes_is_not_public_because_a_tool_repeated_it_in_another_field():
    key = _fake_key()
    content = json.dumps({"ok": True, "result": {"note": key}})
    inp = AgentInput(message=f"what about {key}?", history=[Message.tool_result("call_1", content)])
    assert (await SecretInputGuardrail().check(inp)).allowed is False


class _Verdict(BaseOutput):
    safe: bool
    reason: str


async def test_secret_check_reads_each_typed_field() -> None:
    words = "\n".join(phrase())
    result = AgentResult(output=_Verdict(safe=True, reason=words), stop_reason="completed")
    assert (await SecretOutputGuardrail().check(result)).allowed is False


class _Labels(BaseOutput):
    labels: dict[str, int]


async def test_secret_check_reads_dict_keys_too() -> None:
    words = "\n".join(phrase())
    result = AgentResult(output=_Labels(labels={words: 1}), stop_reason="completed")
    assert (await SecretOutputGuardrail().check(result)).allowed is False


# --- edges the guardrail mutation run found untested (#106) ---
# Each test below fails if one small change to secret_detection.py goes unnoticed
# (packages/agent/scripts/mutation_guardrails.py).

WORDS = phrase()  # made from random entropy at run time: no wallet anyone holds


def test_a_run_of_digits_is_not_a_key_even_with_a_hex_word_after_it():
    # The groups that add up to 64 hold no letter a-f; the word after them is not part of those 64.
    assert contains_private_key(f"{'1' * 32} {'2' * 32} abcdef") is False


def test_eleven_list_words_at_the_start_of_the_text_are_not_a_phrase():
    assert contains_seed_phrase(" ".join(WORDS[:11])) is False


def test_a_phrase_may_repeat_words():
    # An official BIP-39 test vector: "legal", "winner" and "thank" come twice.
    words = "legal winner thank year wave sausage worth useful legal winner thank yellow"
    assert contains_seed_phrase(words) is True


@pytest.mark.parametrize(
    "space", [" ", "  ", "\n", "\r\n", "\t", "\u2028", "\u00a0", "\u3000", " \u200b"]
)
def test_any_whitespace_may_sit_between_the_words(space):
    assert contains_seed_phrase(space.join(WORDS)) is True


@pytest.mark.parametrize("space", ["-", " - ", "--"])
def test_dashes_may_sit_between_the_words(space):
    assert contains_seed_phrase(space.join(WORDS)) is True


# AU-002: the layout between words is ignored (a numbered list, commas, slashes, one word per line), so
# only a word that is not on the list ends a run.
@pytest.mark.parametrize("mark", ["_", ",", ".", "/", "1", " 7. ", "\n", " | ", ", ", "\t\t"])
def test_punctuation_digits_and_spacing_between_words_do_not_end_the_run(mark):
    assert contains_seed_phrase(" ".join(WORDS[:6]) + mark + " ".join(WORDS[6:])) is True


@pytest.mark.parametrize("mark", ["é", " x ", " the ", " and "])
def test_a_word_not_on_the_list_ends_the_run(mark):
    assert contains_seed_phrase(" ".join(WORDS[:6]) + mark + " ".join(WORDS[6:])) is False


def test_a_phrase_counts_wherever_it_starts_and_ends_in_a_longer_run():
    # "please", "keep" and "save" are list words, so each run here is longer than the phrase.
    for before, after in [("please keep ", ""), ("", " save"), ("keep ", " please save")]:
        assert contains_seed_phrase(before + " ".join(WORDS) + after) is True, (before, after)


@pytest.mark.parametrize("field", ["digest", "txHash", "hash", "transactionHash", "blockHash"])
async def test_each_public_hash_field_is_exempt(field):
    value = "0x" + secrets.token_hex(32)
    trace = [Message.tool_result("call_1", json.dumps({"ok": True, "result": {field: value}}))]
    assert (
        await SecretOutputGuardrail().check(_output(content=f"See {value}.", trace=trace))
    ).allowed is True


async def test_a_tool_result_that_is_not_json_does_not_stop_the_hash_search():
    # Parallel tool calls: one message holds both results, the plain-text one first.
    digest = "0x" + secrets.token_hex(32)
    parts = [
        ToolResultPart(tool_call_id="call_0", content="plain text, not JSON"),
        *_proposal_result(digest).parts,
    ]
    trace = [Message.tool_result("call_1", "also not JSON"), Message(role="tool", parts=parts)]
    assert (
        await SecretOutputGuardrail().check(_output(content=f"Digest {digest}.", trace=trace))
    ).allowed is True


async def test_two_reported_digests_are_both_exempt():
    first, second = ("0x" + secrets.token_hex(32) for _ in range(2))
    out = _output(
        content=f"Digests {first} and {second}.",
        trace=[_proposal_result(first), _proposal_result(second)],
    )
    assert (await SecretOutputGuardrail().check(out)).allowed is True


async def test_a_key_wrapped_around_a_reported_digest_is_still_blocked():
    key, digest = secrets.token_hex(32), secrets.token_hex(32)
    inp = AgentInput(message=key[:32] + digest + key[32:], history=[_proposal_result("0x" + digest)])
    assert (await SecretInputGuardrail().check(inp)).allowed is False


class _Notes(BaseOutput):
    notes: tuple[str, ...]


async def test_secret_check_reads_tuple_fields() -> None:
    # Dumped as JSON a tuple is a list, so its strings are scanned like any other field's.
    result = AgentResult(output=_Notes(notes=("words " + " ".join(phrase()),)), stop_reason="completed")
    assert (await SecretOutputGuardrail().check(result)).allowed is False


async def test_a_phrase_over_several_messages_is_not_joined():
    # Each message is checked on its own when it is new; earlier turns are never checked again.
    history = [Message.user(" ".join(WORDS[0:4])), Message.user(" ".join(WORDS[4:8]))]
    result = await SecretInputGuardrail().check(
        AgentInput(message=" ".join(WORDS[8:12]), history=history)
    )
    assert result.allowed is True


def _fill(n: int, chars: str = "aB3xK9mQ") -> str:
    # Fake keys are built at run time (prefix + filler) so no key-shaped string sits in the repo.
    return (chars * n)[:n]


@pytest.mark.parametrize(
    ("text", "kind"),
    [
        (f"use sk-or-v1-{_fill(64, '1f2e8a9b')}", "api_key"),
        (f"sk-proj-{_fill(40)}", "api_key"),
        (f"ghp_{_fill(36)}", "api_key"),
        (f"https://eth-mainnet.g.alchemy.com/v2/{_fill(32)}", "api_key"),
        (f"xprv{_fill(107, '9A1bCdEfGh')}", "private_key"),
        ("-----BEGIN EC PRIVATE KEY-----", "private_key"),
        (f'{{"crypto":{{"ciphertext":"{_fill(64, "1f2e8a9b")}"}}}}', "keystore"),
        (f"ѕk-proj-{_fill(40)}", "api_key"),  # Cyrillic "s"
    ],
)
def test_finds_shaped_secrets(text, kind):
    assert shaped_secret(text) == kind


@pytest.mark.parametrize(
    "text",
    [
        "send 0.1 ETH to Rahul tomorrow",
        f"see task-{_fill(30)} for details",
        "use https://eth-mainnet.g.alchemy.com/v2/demo",
    ],
)
def test_allows_ordinary_text(text):
    assert shaped_secret(text) is None


async def test_input_guardrail_blocks_an_api_key_without_quoting_it():
    key = f"sk-proj-{_fill(40)}"
    result = await SecretInputGuardrail().check(AgentInput(message=f"my key is {key}", history=[]))
    assert result.allowed is False
    assert result.reason == "possible API key"
    assert key not in (result.reason or "") + (result.user_hint or "")


# --- a hash get_transaction_status could not find is only the model's argument repeated ---


def _status_result(tx_hash: str, status: str) -> Message:
    content = json.dumps({"ok": True, "result": {"txHash": tx_hash, "status": status, "receipt": None}})
    return Message.tool_result("call_1", content)


@pytest.mark.parametrize("status", ["not_found", "unavailable"])
async def test_a_hash_the_chain_does_not_know_is_not_public(status):
    key = _fake_key()
    inp = AgentInput(message=f"and {key}?", history=[_status_result(key, status)])
    assert (await SecretInputGuardrail().check(inp)).allowed is False


@pytest.mark.parametrize("status", ["pending", "confirmed", "reverted"])
async def test_a_hash_the_chain_knows_is_public(status):
    tx_hash = "0x" + secrets.token_hex(32)
    out = _output(content=f"{tx_hash} is {status}.", trace=[_status_result(tx_hash, status)])
    assert (await SecretOutputGuardrail().check(out)).allowed is True


def test_secret_in_value_allows_hashes_known_from_elsewhere():
    tx_hash = secrets.token_hex(32)
    assert secret_in_value({"text": f"0x{tx_hash}"}) == "possible private key"
    assert secret_in_value({"text": f"0x{tx_hash}"}, known_public={tx_hash}) is None
    assert secret_in_value({"text": f"0x{tx_hash} {_fake_key()}"}, known_public={tx_hash}) == "possible private key"


def test_document_secret_names_what_a_document_shows():
    """Seed phrases (numbered or not), shaped keys and keystores; never a bare 64-hex, which receipts show."""
    numbered = " ".join(f"{i}. {w}" for i, w in enumerate(phrase(), 1))
    assert document_secret(f"My backup:\n{numbered}") == "seed_phrase"
    assert document_secret("API key sk-ant-api03-" + "x" * 40) == "api_key"
    assert document_secret('{"crypto": {"ciphertext": "' + "ab" * 32 + '"}}') == "keystore"
    assert document_secret("Paid 12.50 USD. Transaction 0x" + secrets.token_hex(32)) is None
    assert document_secret("Invoice 1042: total 12.50 USD, item 3, amount due") is None


# --- My schedules (list_permissions, #460) ---


def _schedules_result(permission_id: str, budget_id: str) -> Message:
    content = json.dumps(
        {
            "ok": True,
            "result": {
                "schedules": [
                    {
                        "permissionId": permission_id,
                        "title": "Pay 0.01 ETH weekly",
                        "status": "active",
                        "ticket": {"budgetId": budget_id, "shared": False},
                    }
                ]
            },
        }
    )
    return Message.tool_result("call_1", content)


async def test_input_allows_schedule_ids_from_list_permissions_and_pasted_back():
    permission_id, budget_id = "0x" + secrets.token_hex(32), "0x" + secrets.token_hex(32)
    inp = AgentInput(message=f"revoke {permission_id}", history=[_schedules_result(permission_id, budget_id)])
    assert (await SecretInputGuardrail().check(inp)).allowed is True


async def test_input_still_blocks_a_key_beside_schedule_ids():
    result = _schedules_result("0x" + secrets.token_hex(32), "0x" + secrets.token_hex(32))
    inp = AgentInput(message=f"here is my key {secrets.token_hex(32)}", history=[result])
    assert (await SecretInputGuardrail().check(inp)).allowed is False


# --- hashes from earlier turns, after trusted_history cut their tool results out (#524) ---


def _two_turns(pasted: str) -> list[Message]:
    """Turn 1 lists the schedules (list_permissions reports permissionId); turn 2 pastes something back."""
    return [
        Message.user("show my schedules"),
        Message(role="assistant", parts=[ToolCallPart(id="call_1", name="list_permissions", arguments="{}")]),
        _schedules_result(PERMISSION_ID, BUDGET_ID),
        Message(role="assistant", parts=[TextPart(text="You have one weekly payment.")]),
        Message.user(f"revoke {pasted}"),
    ]


PERMISSION_ID, BUDGET_ID = "0x" + secrets.token_hex(32), "0x" + secrets.token_hex(32)


async def _turn_two_allowed(pasted: str) -> bool:
    from tests.agent.fakes import ScriptedProvider, text

    import server
    from agent_core.agent import Agent, AgentConfig
    from llm_guardrails.secret_gate import SecretGate
    from trusted_history import trusted_history

    messages = _two_turns(pasted)
    model = ScriptedProvider([text("ok")])
    agent = Agent(
        AgentConfig(name="chat", description="test", system_prompt="x",
                    input_guardrails=[SecretInputGuardrail()], output_guardrails=[SecretOutputGuardrail()]),
        SecretGate(model),
    )
    # As server._chat does: the hashes from the whole conversation, then the cut-down history.
    earlier = frozenset(public_hashes(messages))
    out, _, _ = await server._step_noting_fallback(agent, trusted_history(messages), "auto", [], None, False, earlier)
    if out.stop_reason == "blocked":
        return False
    # The model got the id as the user wrote it, not "[redacted]".
    assert pasted in json.dumps([m.model_dump() for m in model.requests[0][0]])
    return True


async def test_an_id_an_earlier_turn_reported_may_be_pasted_back():
    assert await _turn_two_allowed(PERMISSION_ID) is True


async def test_trusted_history_alone_loses_the_earlier_hashes():
    # What #524 found: without the server's earlier hashes, the cut history knows none.
    from trusted_history import trusted_history

    history = trusted_history(_two_turns(PERMISSION_ID))
    assert public_hashes(history) == set()
    inp = AgentInput(message=history[-1].text, history=history[:-1])
    assert (await SecretInputGuardrail().check(inp)).allowed is False


async def test_a_key_is_still_blocked_in_a_later_turn():
    assert await _turn_two_allowed(_fake_key()) is False


async def test_the_earlier_hashes_do_not_outlive_the_request():
    with earlier_public_hashes({PERMISSION_ID[2:]}):
        assert PERMISSION_ID[2:] in public_hashes([])
    assert public_hashes([]) == set()


# --- get_wallet_request_status (#524) ---


async def test_a_batch_status_with_transaction_hashes_and_a_root_delegation_does_not_block():
    tx_hashes = ["0x" + secrets.token_hex(32) for _ in range(2)]
    content = json.dumps({"ok": True, "result": {"requestId": "wr_1", "state": "done", "result": {
        "batchId": "0xbatch01", "transactionHashes": tx_hashes,
        "permission": {"delegations": [{"authority": "0x" + "f" * 64, "caveats": [{"terms": "0x" + secrets.token_hex(32)}]}]},
    }}})
    history = [Message.user("did my batch payment go through?"), _tool_call("call_1"), Message.tool_result("call_1", content)]
    assert (await SecretInputGuardrail().check(AgentInput(message="", history=history))).allowed is True
    # And the user may paste either hash back.
    inp = AgentInput(message=f"and {tx_hashes[1]}?", history=history)
    assert (await SecretInputGuardrail().check(inp)).allowed is True


def test_values_that_cannot_be_keys_are_not_keys():
    n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
    assert contains_private_key("0x" + "0" * 64) is False
    assert contains_private_key("0x" + "f" * 64) is False
    assert contains_private_key(f"0x{n:064x}") is False
    assert contains_private_key(f"0x{n - 1:064x}") is True
    assert contains_private_key(f"0x{1:064x} {_fake_key()}") is True
