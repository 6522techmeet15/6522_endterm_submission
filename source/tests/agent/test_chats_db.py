"""Chats in general.db (chats_db.py): one ordered entry log per chat, checked per kind."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

import chats_db
import documents_db

KEY = "0x" + "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318"
PHRASE = "abandon " * 11 + "about"
TX_HASH = "0x" + "ab" * 32


def user(entry_id: str = "e1", **extra) -> dict:
    return {"id": entry_id, "turnId": "t1", "at": 1, "kind": "user", "redacted": "pay Rahul", "status": "running", **extra}


def assistant(entry_id: str = "e2", **extra) -> dict:
    return {"id": entry_id, "turnId": "t1", "at": 2, "kind": "assistant", "action": "tool_call", "by": "model",
            "toolCalls": [{"id": "c1", "name": "propose_transfer", "args": "{}", "ok": True,
                           "result": {"txHash": TX_HASH}, "forModel": {"ok": True}}], **extra}


def ethps(entry_id: str = "e3", **extra) -> dict:
    return {"id": entry_id, "turnId": "t1", "at": 3, "kind": "ethps", "type": "info", "text": "Saved.", **extra}


def card(entry_id: str = "e4", **extra) -> dict:
    return {"id": entry_id, "turnId": "t1", "at": 4, "kind": "card", "card": "transfer", "ref": "8d4a0e3b-cada-4cb0",
            "text": "checked a transfer of 0.01 ETH to Rahul.", **extra}


@pytest.fixture(autouse=True)
def db_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / "general.db"
    monkeypatch.setenv("GENERAL_DB", str(path))
    return path


def test_a_chat_keeps_its_entries_in_order_and_a_replaced_entry_keeps_its_place() -> None:
    chats_db.create_chat("chat-1", "Pay Rahul", now=1)
    for entry in (user(), assistant(), ethps(), card()):
        chats_db.put_entry("chat-1", entry)
    chats_db.put_entry("chat-1", user(status="ok"))
    chats_db.put_entry("chat-1", card(outcome="Expired before it was approved. Nothing was sent."))
    chat = chats_db.get_chat("chat-1")
    assert [e["id"] for e in chat["entries"]] == ["e1", "e2", "e3", "e4"]
    assert chat["entries"][3] == card(outcome="Expired before it was approved. Nothing was sent.")
    assert chat["entries"][0] == user(status="ok")
    assert chat["entries"][1] == assistant()
    assert chat["title"] == "Pay Rahul" and chat["renamed"] is False


def test_a_pasted_message_and_the_requests_a_card_stands_for_are_kept() -> None:
    chats_db.create_chat("chat-1", "x")
    chats_db.put_entry("chat-1", user(origin="pasted", draftPasted=True))
    chats_db.put_entry("chat-1", card(claims=["t1:0", "t1:complex:0xabc"]))
    entries = chats_db.get_chat("chat-1")["entries"]
    assert entries == [user(origin="pasted", draftPasted=True), card(claims=["t1:0", "t1:complex:0xabc"])]


def test_where_pasted_text_sits_is_kept() -> None:
    chats_db.create_chat("chat-1", "x")
    chats_db.put_entry("chat-1", user(draftPasted=True, pastedRanges=[[0, 3], [4, 9]]))
    chats_db.put_entry("chat-1", user("e2", draftPasted=True, pastedRanges=[]))
    entries = chats_db.get_chat("chat-1")["entries"]
    assert [e["pastedRanges"] for e in entries] == [[[0, 3], [4, 9]], []]


def test_list_update_and_delete() -> None:
    chats_db.create_chat("chat-1", "One", now=1)
    chats_db.create_chat("chat-2", "Two", now=2)
    assert [c["id"] for c in chats_db.list_chats()] == ["chat-2", "chat-1"]
    chats_db.update_chat("chat-1", title="Renamed", renamed=True, now=3)
    chat = chats_db.get_chat("chat-1")
    assert (chat["title"], chat["renamed"]) == ("Renamed", True)
    assert [c["id"] for c in chats_db.list_chats()] == ["chat-1", "chat-2"]
    assert chats_db.delete_chat("chat-1") is True and chats_db.delete_chat("chat-1") is False
    with pytest.raises(chats_db.ChatError) as err:
        chats_db.get_chat("chat-1")
    assert err.value.status == 404


def test_deleting_a_chat_deletes_its_documents(monkeypatch: pytest.MonkeyPatch) -> None:
    deleted: list[str] = []
    monkeypatch.setattr(documents_db, "delete_chat", deleted.append)
    chats_db.create_chat("chat-1", "One")
    chats_db.put_entry("chat-1", user())
    chats_db.delete_chat("chat-1")
    chats_db.delete_chat("never-saved")  # its documents still go
    assert deleted == ["chat-1", "never-saved"]


def test_past_max_chats_the_oldest_chats_and_their_documents_go(monkeypatch: pytest.MonkeyPatch) -> None:
    deleted: list[str] = []
    monkeypatch.setattr(documents_db, "delete_chat", deleted.append)
    monkeypatch.setattr(chats_db, "MAX_CHATS", 2)
    for n in range(3):
        chats_db.create_chat(f"chat-{n}", "x", now=n)
    assert [c["id"] for c in chats_db.list_chats()] == ["chat-2", "chat-1"]
    assert deleted == ["chat-0"]


def test_an_entry_needs_a_saved_chat_and_its_own_id() -> None:
    with pytest.raises(chats_db.ChatError) as err:
        chats_db.put_entry("chat-1", user())
    assert err.value.status == 404
    chats_db.create_chat("chat-1", "x")
    chats_db.create_chat("chat-2", "x")
    chats_db.put_entry("chat-1", user())
    with pytest.raises(chats_db.ChatError) as err:
        chats_db.put_entry("chat-2", user())
    assert err.value.status == 409
    with pytest.raises(chats_db.ChatError) as err:
        chats_db.create_chat("chat-1", "x")
    assert err.value.status == 409


def test_the_notes_of_a_question_card_are_kept() -> None:
    # #553: the page saves what a question card asked and what the user picked on it with their turns.
    chats_db.create_chat("chat-1", "x")
    for entry in (ethps("q1", type="question", text="[question] The app asked ..."), ethps("p1", type="pick", text="[picked] ...")):
        chats_db.put_entry("chat-1", entry)
    assert [e["type"] for e in chats_db.get_chat("chat-1")["entries"]] == ["question", "pick"]


@pytest.mark.parametrize("entry", [
    user(status="done"), user(raw="pay Rahul"), user(redacted=None), user(masked="pay NAME_1"), {**user(), "kind": "notice"},
    user(entry_id="bad id!"), user(at=-1), user(at=True),
    assistant(action="answer"), assistant(by="user"), assistant(incomplete="timeout"),
    assistant(toolCalls=[{"id": "c1", "name": "x", "args": "{}", "button": True}]),
    assistant(toolCalls=[{"id": "c1", "name": "x", "args": {}}]),
    ethps(type="debug"), ethps(text=None),
    card(card="swap"), card(ref="bad id!"), card(text=None), card(outcome=3), card(state="expired"),
    user(origin="typed"), user(draftPasted=False),
    user(pastedRanges="0-3"), user(pastedRanges=[[0, 10]]), user(pastedRanges=[[3, 3]]), user(pastedRanges=[[4, 6], [0, 2]]),
    user(pastedRanges=[[0, True]]), user(pastedRanges=[[0, 1, 2]]), user(pastedRanges=[[0, 1]] * 65), card(claims=[]), card(claims="t1:0"), card(claims=[3]),
    "not an object",
])
def test_bad_entries_are_refused(entry: object) -> None:
    chats_db.create_chat("chat-1", "x")
    with pytest.raises(chats_db.ChatError) as err:
        chats_db.put_entry("chat-1", entry)
    assert err.value.status == 400
    assert chats_db.get_chat("chat-1")["entries"] == []


def test_a_long_entry_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(chats_db, "MAX_ENTRY_CHARS", 1000)
    chats_db.create_chat("chat-1", "x")
    with pytest.raises(chats_db.ChatError, match="chats.max_entry_chars"):
        chats_db.put_entry("chat-1", ethps(text="x" * 1000))


@pytest.mark.parametrize("entry", [
    user(redacted=f"my key {KEY}"), user(reason=PHRASE), ethps(text=PHRASE),
    assistant(text=PHRASE), assistant(toolCalls=[{"id": "c1", "name": "x", "args": json.dumps({"k": PHRASE})}]),
    assistant(toolCalls=[{"id": "c1", "name": "x", "args": "{}", "result": {"note": PHRASE}}]),
])
def test_an_entry_holding_a_key_or_seed_phrase_is_refused(entry: dict) -> None:
    chats_db.create_chat("chat-1", "x")
    with pytest.raises(chats_db.ChatError, match="private key or seed phrase"):
        chats_db.put_entry("chat-1", entry)
    assert chats_db.get_chat("chat-1")["entries"] == []


@pytest.mark.parametrize("entry", [
    ethps(text=KEY), assistant(text=KEY), assistant(toolCalls=[{"id": "c1", "name": "x", "args": f'{{"k": "{KEY}"}}'}]),
    assistant(toolCalls=[{"id": "c1", "name": "x", "args": "{}", "result": {"authority": "0x" + "f" * 64, "note": KEY}}]),
])
def test_64_hex_outside_the_users_words_is_saved(entry: dict) -> None:
    # Tool results and what the model or the page wrote hold hashes, ids and delegation values: only the user's words
    # are checked for bare 64-hex keys (#524).
    chats_db.create_chat("chat-1", "x")
    chats_db.put_entry("chat-1", entry)
    assert len(chats_db.get_chat("chat-1")["entries"]) == 1


def test_a_title_holding_a_secret_is_refused() -> None:
    with pytest.raises(chats_db.ChatError, match="private key or seed phrase"):
        chats_db.create_chat("chat-1", f"key {KEY}")
    chats_db.create_chat("chat-1", "x")
    with pytest.raises(chats_db.ChatError, match="private key or seed phrase"):
        chats_db.update_chat("chat-1", title=f"renamed {PHRASE}")


def test_a_transaction_hash_in_a_tool_result_is_saved() -> None:
    chats_db.create_chat("chat-1", "x")
    chats_db.put_entry("chat-1", assistant())
    assert chats_db.get_chat("chat-1")["entries"][0]["toolCalls"][0]["result"] == {"txHash": TX_HASH}


def reply(text: str, entry_id: str = "e5") -> dict:
    return {"id": entry_id, "turnId": "t1", "at": 5, "kind": "assistant", "action": "final", "by": "model", "text": text}


def status_call(tx_hash: str, status: str, entry_id: str = "e2") -> dict:
    """An assistant entry holding a get_transaction_status result, shaped as tracking.ts returns it."""
    result = {"ok": True, "result": {"txHash": tx_hash, "status": status, "receipt": None}}
    return assistant(entry_id, toolCalls=[{"id": "c1", "name": "get_transaction_status", "args": "{}", "ok": True,
                                           "result": result, "forModel": result}])


def test_a_reply_repeating_a_hash_an_earlier_tool_result_reported_is_saved() -> None:
    chats_db.create_chat("chat-1", "x")
    chats_db.put_entry("chat-1", assistant())
    chats_db.put_entry("chat-1", reply(f"Sent 0.01 ETH to Rahul: {TX_HASH}"))
    assert [e["id"] for e in chats_db.get_chat("chat-1")["entries"]] == ["e2", "e5"]


def test_an_entry_saved_again_may_repeat_a_hash_a_later_tool_result_reported() -> None:
    chats_db.create_chat("chat-1", "x")
    chats_db.put_entry("chat-1", reply("Looking.", entry_id="e1"))
    chats_db.put_entry("chat-1", assistant())
    chats_db.put_entry("chat-1", reply(f"Found {TX_HASH}.", entry_id="e1"))
    assert chats_db.get_chat("chat-1")["entries"][0]["text"] == f"Found {TX_HASH}."


def test_a_user_message_repeating_a_reported_hash_is_saved() -> None:
    chats_db.create_chat("chat-1", "x")
    chats_db.put_entry("chat-1", assistant())
    chats_db.put_entry("chat-1", user("e6", redacted=f"is {TX_HASH} done?"))
    assert len(chats_db.get_chat("chat-1")["entries"]) == 2


def test_a_key_next_to_a_reported_hash_is_still_refused() -> None:
    chats_db.create_chat("chat-1", "x")
    chats_db.put_entry("chat-1", assistant())
    with pytest.raises(chats_db.ChatError, match="private key or seed phrase"):
        chats_db.put_entry("chat-1", user("e6", redacted=f"{TX_HASH} and {KEY}"))
    assert len(chats_db.get_chat("chat-1")["entries"]) == 1


def test_a_hash_reported_in_another_chat_does_not_count() -> None:
    chats_db.create_chat("chat-1", "x")
    chats_db.create_chat("chat-2", "y")
    chats_db.put_entry("chat-1", assistant())
    with pytest.raises(chats_db.ChatError, match="private key or seed phrase"):
        chats_db.put_entry("chat-2", user("e6", redacted=TX_HASH))


@pytest.mark.parametrize("status", ["not_found", "unavailable"])
def test_a_hash_the_chain_does_not_know_is_not_public(status: str) -> None:
    # get_transaction_status repeats the model's argument: with these statuses it proves nothing.
    chats_db.create_chat("chat-1", "x")
    chats_db.put_entry("chat-1", status_call(KEY, status))
    with pytest.raises(chats_db.ChatError, match="private key or seed phrase"):
        chats_db.put_entry("chat-1", user("e6", redacted=f"and {KEY}?"))


@pytest.mark.parametrize("status", ["pending", "confirmed", "reverted"])
def test_a_hash_the_chain_knows_is_public(status: str) -> None:
    chats_db.create_chat("chat-1", "x")
    chats_db.put_entry("chat-1", status_call(TX_HASH, status))
    chats_db.put_entry("chat-1", reply(f"Your transaction {TX_HASH} is {status}."))
    assert len(chats_db.get_chat("chat-1")["entries"]) == 2
