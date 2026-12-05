"""Checked documents in general.db (documents_db.py), the model's copy of read_document results
(document_context.py), the document rule of the secret guardrail, and the chat server's routes."""

from __future__ import annotations

import base64
import http.client
import json
import os
import re
import secrets
import sqlite3
import threading
from collections.abc import Iterator
from contextlib import closing
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

import document_context
from sub_agents.wallet_assistant.prompt import FULL_PROMPT
import documents_db
import server
from agent_core.io import AgentInput
from agent_core.messages import Message, TextPart, ToolCallPart, ToolResultPart
from llm_guardrails.secret_detection import BIP39_WORDS, DOCUMENT_BLOCK, SecretInputGuardrail, contains_document_seed_phrase
from span_reader.model import MAX_CHARS, SpanReaderUnavailable
from span_reader.redaction import answer_indexes, redact_chat

CHAT_TOKEN = "test-chat-token-0123456789"
STORE_TOKEN = "test-store-token-0123456789"
DEV_PAGE = "http://localhost:5173"
DOC = "a" * 32
OTHER = "b" * 32
CHAT = "chat-1"
PAYEE = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
TX_HASH = "0x" + "ab" * 32


def stored(doc_id: str = DOC, chat_id: str = CHAT, verdict: str = "PASS", **extra) -> dict:
    body = {
        "documentId": doc_id, "chatId": chat_id, "verdict": verdict, "isolation": "subprocess",
        "findings": [], "removed": {"hiddenItems": 0},
        "pages": {"1": f"Invoice 42\nPay 0.5 ETH to {PAYEE}\nTx {TX_HASH}", "2": "Thank you"},
        "payment": {"lines": [], "fields": [
            {"name": "payee_address", "value": PAYEE, "source": {"page": 1}},
            {"name": "amount", "value": "0.5", "source": {"page": 1}},
        ], "candidates": [], "needsUserChoice": False},
    }
    body.update(extra)
    return body


@pytest.fixture(autouse=True)
def db_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / "general.db"
    monkeypatch.setenv("GENERAL_DB", str(path))
    return path


# --- documents_db -------------------------------------------------------------------------------


def test_a_document_is_stored_once_and_read_without_its_text() -> None:
    documents_db.put(stored())
    page = documents_db.read_for_page(DOC, "pay this invoice")
    assert page["trust"] == "untrusted_document" and page["pages"] == 2
    assert page["fields"][0]["value"] == PAYEE
    assert "Invoice 42" not in json.dumps(page)  # the page never gets the text
    with pytest.raises(documents_db.DocumentError) as err:
        documents_db.put(stored())
    assert err.value.code == "DOCUMENT_EXISTS"


def test_every_prompt_that_reads_a_document_is_added() -> None:
    documents_db.put(stored())
    documents_db.read_for_page(DOC, "summarise it")
    documents_db.read_for_page(DOC, "now pay it")
    documents_db.read_for_page(DOC, "   ")  # nothing to keep
    assert documents_db.prompts(DOC) == ["summarise it", "now pay it"]


def test_the_model_gets_the_text_in_a_pdf_tag() -> None:
    documents_db.put(stored())
    text = documents_db.text_for_model(DOC)
    assert text is not None
    assert text.startswith(f'<pdf id="{DOC}" trust="untrusted_document">') and text.endswith("</pdf>")
    assert '<page n="1">' in text and '<page n="2">' in text and "Invoice 42" in text


@pytest.mark.parametrize("secret", [
    "1 orange 2 pencil 3 river 4 garden 5 window 6 silver 7 planet 8 coffee 9 rabbit 10 ladder 11 mirror 12 forest",
    "API key sk-ant-api03-" + "x" * 40,
])
def test_page_text_showing_a_seed_phrase_or_key_is_never_stored(secret: str) -> None:
    """The reader rejects such a document first; this refuses one that skipped it. A page with a transaction hash
    (stored()'s page 1) is still kept."""
    with pytest.raises(documents_db.DocumentError) as err:
        documents_db.put(stored(pages={"1": "Invoice 42", "2": secret}))
    assert err.value.code == "BAD_REQUEST"
    with pytest.raises(documents_db.DocumentError) as err:
        documents_db.read_for_page(DOC, "x")
    assert err.value.code == "DOCUMENT_NOT_FOUND"


def test_a_rejected_document_keeps_no_text_and_cannot_be_read() -> None:
    documents_db.put(stored(verdict="REJECT"))
    assert documents_db.text_for_model(DOC) is None
    for call in (lambda: documents_db.read_for_page(DOC, "x"), lambda: documents_db.confirm(DOC)):
        with pytest.raises(documents_db.DocumentError) as err:
            call()
        assert err.value.code == "DOCUMENT_REJECTED"


def test_a_flag_is_read_only_after_continue() -> None:
    documents_db.put(stored(verdict="FLAG"))
    with pytest.raises(documents_db.DocumentError) as err:
        documents_db.read_for_page(DOC, "x")
    assert err.value.code == "FLAG_NOT_CONFIRMED"
    assert documents_db.text_for_model(DOC) is None
    assert documents_db.confirm(DOC)["confirmed"] is True
    assert documents_db.read_for_page(DOC, "x")["verdict"] == "FLAG"


def test_deleting_a_chat_deletes_its_documents_and_prompts_only() -> None:
    documents_db.put(stored())
    documents_db.put(stored(doc_id=OTHER, chat_id="chat-2"))
    documents_db.read_for_page(DOC, "summarise it")
    assert documents_db.delete_chat(CHAT) == 1
    with pytest.raises(documents_db.DocumentError) as err:
        documents_db.read_for_page(DOC, "x")
    assert err.value.code == "DOCUMENT_NOT_FOUND"
    assert documents_db.read_for_page(OTHER, "x")["documentId"] == OTHER


@pytest.mark.parametrize("change", [
    {"documentId": "not-hex"}, {"chatId": "Bad Chat!"}, {"verdict": "MAYBE"},
    {"pages": {"26": "too many pages"}}, {"pages": {"1": 5}},
    {"payment": {"lines": [{"payee_address": "0x12", "amount": "1"}]}},
    {"payment": {"fields": [{"name": "issuer", "value": "x", "source": {}}]}},
])
def test_bad_bodies_are_refused(change: dict) -> None:
    with pytest.raises(documents_db.DocumentError) as err:
        documents_db.put(stored(**change))
    assert err.value.status == 400


def test_a_payee_name_without_an_address_is_stored() -> None:
    payment = {"lines": [], "fields": [
        {"name": "payee_name", "value": "Asha", "source": {"page": 1}},
        {"name": "amount", "value": "0.0001", "source": {"page": 1}},
    ], "candidates": [], "needsUserChoice": False}
    documents_db.put(stored(payment=payment))
    assert documents_db.read_for_page(DOC, "pay this invoice")["fields"][0] == payment["fields"][0]


PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 20
CROP = {"number": 1, "page": 1, "box": [10, 20, 400, 80], "png": base64.b64encode(PNG).decode()}


def _checked_payment(crop: int | None = 1) -> dict:
    return {"lines": [], "candidates": [], "needsUserChoice": False, "fields": [
        {"name": "payee_address", "value": "0x" + "ab" * 20,
         "source": {"page": 1, "bbox": [0, 0, 0, 0], "method": "file_and_picture", "check": "matched", "crop": crop}}]}


def test_a_values_crop_is_stored_and_the_page_reads_it_with_the_values() -> None:
    documents_db.put(stored(payment=_checked_payment(), crops=[CROP]))
    assert documents_db.read_for_page(DOC, "pay")["fields"][0]["source"]["check"] == "matched"
    assert documents_db.crop_png(DOC, 1) == PNG
    with pytest.raises(documents_db.DocumentError) as err:
        documents_db.crop_png(DOC, 2)
    assert err.value.status == 404
    assert "png" not in documents_db.text_for_model(DOC, CHAT) and "crop" not in documents_db.text_for_model(DOC, CHAT)


def test_a_flags_value_crops_wait_for_continue() -> None:
    documents_db.put(stored(verdict="FLAG", crops=[CROP]))
    with pytest.raises(documents_db.DocumentError) as err:
        documents_db.crop_png(DOC, 1)
    assert err.value.code == "FLAG_NOT_CONFIRMED"
    documents_db.confirm(DOC)
    assert documents_db.crop_png(DOC, 1) == PNG


FINDING = {"id": "hidden_text", "severity": "reject", "page": 0, "reason": "Page 1 hides payment details.",
           "box": [10, 20, 400, 80], "crop": 2}


@pytest.mark.parametrize("verdict", ["FLAG", "REJECT"])
def test_where_a_finding_is_shows_before_any_continue(verdict) -> None:
    documents_db.put(stored(verdict=verdict, findings=[FINDING], crops=[CROP, {**CROP, "number": 2}]))
    assert documents_db.crop_png(DOC, 2) == PNG  # the finding's
    with pytest.raises(documents_db.DocumentError):
        documents_db.crop_png(DOC, 1)  # a payment value's: not before Continue anyway (never, for a REJECT)
    with closing(documents_db._connect()) as conn:
        assert documents_db.summary(documents_db._row(conn, DOC))["findings"][0] | {} == FINDING


@pytest.mark.parametrize("bad", [{"box": [0, 0, 0, 5]}, {"box": "x"}, {"crop": 0}, {"crop": True}, {"crop": 99}])
def test_a_bad_finding_place_refuses_the_document(bad) -> None:
    with pytest.raises(documents_db.DocumentError):
        documents_db.put(stored(findings=[{**FINDING, **bad}]))


def test_deleting_the_chat_deletes_its_crops_and_the_old_pictures_table_is_gone() -> None:
    documents_db.put(stored(crops=[CROP]))
    documents_db.delete_chat(CHAT)
    with closing(sqlite3.connect(os.environ["GENERAL_DB"])) as conn:
        assert conn.execute("SELECT COUNT(*) FROM document_crops").fetchone() == (0,)
        tables = {name for (name,) in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert "document_images" not in tables


def test_page_tags_are_plain() -> None:
    documents_db.put(stored())
    assert "pictures_not_read" not in documents_db.text_for_model(DOC, CHAT)
    assert "pictures_not_read" not in FULL_PROMPT  # every skill file


@pytest.mark.parametrize("crop", [
    {**CROP, "number": 0}, {**CROP, "number": 41}, {**CROP, "page": 0}, {**CROP, "page": 26}, {**CROP, "page": True},
    {**CROP, "box": [1, 2, 3]}, {**CROP, "box": [1, 2, 3, 4.5]}, {**CROP, "box": [5, 0, 1, 10]}, {**CROP, "box": [-1, 0, 1, 1]},
    {**CROP, "png": "%%%"}, {**CROP, "png": base64.b64encode(b"GIF89a").decode()}, {**CROP, "png": None}, "crop",
    {**CROP, "png": base64.b64encode(PNG + b"\x00" * 200_000).decode()},
])
def test_a_bad_crop_refuses_the_document(crop) -> None:
    with pytest.raises(documents_db.DocumentError) as err:
        documents_db.put(stored(crops=[crop]))
    assert err.value.status == 400


def test_crops_have_a_count_a_number_and_a_total_size_limit(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(documents_db.DocumentError):
        documents_db.put(stored(crops=[{**CROP, "number": n} for n in range(1, 42)]))
    with pytest.raises(documents_db.DocumentError):
        documents_db.put(stored(crops=[CROP, CROP]))  # the same number twice
    monkeypatch.setattr(documents_db, "MAX_CROPS_TOTAL", len(PNG) * 2)
    documents_db.put(stored(crops=[CROP, {**CROP, "number": 2}]))
    with pytest.raises(documents_db.DocumentError):
        documents_db.put(stored(doc_id=OTHER, crops=[CROP, {**CROP, "number": 2}, {**CROP, "number": 3}]))


@pytest.mark.parametrize("source", [{"page": 1, "check": "maybe"}, {"page": 1, "crop": 0}, {"page": 1, "crop": "1"}])
def test_a_values_check_and_crop_are_checked(source) -> None:
    payment = _checked_payment()
    payment["fields"][0]["source"] = source
    with pytest.raises(documents_db.DocumentError):
        documents_db.put(stored(payment=payment))


def test_a_findings_step_is_kept_and_old_findings_without_one_still_load() -> None:
    finding = {"id": "hidden_text", "severity": "flag", "page": 0, "reason": "Page 1 has hidden text.", "step": "compare"}
    documents_db.put(stored(verdict="FLAG", findings=[finding, {**finding, "step": None}]))
    assert documents_db.confirm(DOC)["findings"] == [finding, {k: v for k, v in finding.items() if k != "step"}]
    with pytest.raises(documents_db.DocumentError):
        documents_db.put(stored(doc_id=OTHER, findings=[{**finding, "step": "x" * 33}]))


# --- document_context ------------------------------------------------------------------------------


def _turn(doc_id: str = DOC, call_id: str = "c1", content: str | None = None) -> list[Message]:
    return [
        Message(role="user", parts=[TextPart(text="summarise the invoice")]),
        Message(role="assistant", parts=[ToolCallPart(id=call_id, name="read_document", arguments=json.dumps({"documentId": doc_id}))]),
        Message(role="tool", parts=[ToolResultPart(tool_call_id=call_id, content=content or json.dumps({"ok": True, "result": {"documentId": doc_id}}))]),
    ]


def test_this_turns_read_document_result_is_the_text_alone() -> None:
    documents_db.put(stored())
    page = json.dumps({"ok": True, "result": {"documentId": DOC, "fields": [{"name": "amount", "value": "0.5"}], "nextStep": "pay"}})
    out = document_context.with_document_text(_turn(content=page), CHAT)
    content = out[-1].parts[0].content
    assert content == documents_db.text_for_model(DOC)  # the page's payment values stay with the page


def test_earlier_turns_keep_the_page_result_only() -> None:
    documents_db.put(stored())
    messages = _turn() + [Message(role="assistant", parts=[TextPart(text="done")]),
                          Message(role="user", parts=[TextPart(text="what is gas?")])]
    out = document_context.with_document_text(messages, CHAT)
    assert all("<pdf" not in p.content for m in out for p in m.parts if isinstance(p, ToolResultPart))


def test_a_failed_or_unknown_read_gets_no_text() -> None:
    documents_db.put(stored())
    failed = document_context.with_document_text(_turn(content=json.dumps({"ok": False, "error": {"code": "X"}})), CHAT)
    assert "<pdf" not in failed[-1].parts[0].content
    unknown = document_context.with_document_text(_turn(doc_id=OTHER), CHAT)
    assert document_context.UNAVAILABLE_NOTE in unknown[-1].parts[0].content


def test_a_document_of_another_chat_gets_no_text() -> None:
    documents_db.put(stored())
    content = document_context.with_document_text(_turn(), "chat-b")[-1].parts[0].content
    assert "<pdf" not in content and document_context.UNAVAILABLE_NOTE in content


# --- tags in user messages ------------------------------------------------------------------------


def _tag(doc_id: str = DOC) -> str:
    return f'<document id="{doc_id}" name="invoice.pdf"/>'


def _results(messages: list[Message]) -> list[ToolResultPart]:
    return [p for m in messages for p in m.parts if isinstance(p, ToolResultPart)]


def test_the_latest_messages_tag_is_read_right_after_it() -> None:
    documents_db.put(stored())
    link = f'<link id="{OTHER}" url="https://x.example/a?b=1&amp;c=2"/>'
    documents_db.put(stored(doc_id=OTHER))
    out = document_context.with_tagged_documents([Message.user(f"pay this\n{_tag()}\n{link}")], CHAT)
    assert [m.role for m in out] == ["user", "assistant", "tool"]
    calls = [p for p in out[1].parts if isinstance(p, ToolCallPart)]
    assert [(c.name, json.loads(c.arguments)) for c in calls] == [("read_document", {"documentId": DOC}), ("read_document", {"documentId": OTHER})]
    results = _results(out)
    assert [r.content for r in results] == [documents_db.text_for_model(DOC, CHAT), documents_db.text_for_model(OTHER, CHAT)]
    assert not any(r.is_error for r in results)
    assert out[0].text == f"pay this\n{_tag()}\n{link}"  # the message itself is unchanged


def test_a_tag_gets_no_text_unless_the_document_is_this_chats_and_usable() -> None:
    documents_db.put(stored())
    documents_db.put(stored(doc_id=OTHER, verdict="FLAG"))
    for doc_id, chat in ((DOC, "chat-2"), (DOC, None), (OTHER, CHAT), ("c" * 32, CHAT)):
        out = document_context.with_tagged_documents([Message.user(_tag(doc_id))], chat)
        [result] = _results(out)
        assert result.is_error and "<pdf" not in result.content and document_context.UNAVAILABLE_NOTE in result.content


def test_earlier_messages_keep_their_tags_with_a_line_on_reading_them_again() -> None:
    documents_db.put(stored())
    messages = [Message.user(f"pay this\n{_tag()}"), Message(role="assistant", parts=[TextPart(text="Paid.")]), Message.user("again please")]
    out = document_context.with_tagged_documents(messages, CHAT)
    assert [m.role for m in out] == ["user", "assistant", "user"]
    assert out[0].text == f'pay this\n{_tag()}\n(Content not included. Call read_document with documentId "{DOC}" to read it.)'
    assert not _results(out)


def test_a_tagged_document_is_read_after_the_answer_to_a_collision_question() -> None:
    # The server asked about a saved contact's name first; the user's answer comes next.
    documents_db.put(stored())
    messages = [Message.user(f"pay rent 500 for this\n{_tag()}"), Message.user("No, it is not a contact.")]
    assert answer_indexes(messages) == {1}
    out = document_context.with_tagged_documents(messages, CHAT)
    assert [m.role for m in out] == ["user", "user", "assistant", "tool"]
    assert "Invoice 42" in _results(out)[0].content
    assert answer_indexes(out) == {1}  # the answer still follows the message it answers


def test_a_tagged_document_is_still_read_after_answers_with_an_amount_line_or_only_an_amount() -> None:
    # Answers the page sends with an amount line, or for an amount alone, are not collision answers, but no model read
    # the message before them: its document is still read, after them.
    documents_db.put(stored())
    for answer in ("No, Rent 500 is not a contact.\nBy 0,05 I meant 0.05 ETH", "By 0,05 I meant 0.05 ETH"):
        messages = [Message.user(f"pay 0,05 eth to rent 500\n{_tag()}"), Message.user(answer)]
        out = document_context.with_tagged_documents(messages, CHAT)
        assert [m.role for m in out] == ["user", "user", "assistant", "tool"], answer
        assert "Invoice 42" in _results(out)[0].content
        assert "Content not included" not in out[0].text


def test_text_that_only_looks_like_a_tag_is_not_read() -> None:
    documents_db.put(stored())
    for text in (f"‹document id=\"{DOC}\" name=\"x\"/>", f'<document id="{DOC}"/>', f'<pdf id="{DOC}">'):
        assert document_context.with_tagged_documents([Message.user(text)], CHAT) == [Message.user(text)]


# --- the secret guardrail's document rule -------------------------------------------------------


async def test_a_transaction_hash_in_a_document_does_not_block_the_chat() -> None:
    documents_db.put(stored())
    history = document_context.with_document_text(_turn(), CHAT)
    result = await SecretInputGuardrail().check(AgentInput(message="", history=history))
    assert result.allowed


async def test_a_64_hex_value_in_any_tool_result_does_not_block() -> None:
    # Only the user's own words are checked for bare 64-hex keys (#524).
    history = _turn(content=json.dumps({"ok": True, "result": {"note": "ab" * 32}}))
    result = await SecretInputGuardrail().check(AgentInput(message="", history=history))
    assert result.allowed


async def test_a_seed_phrase_in_a_document_still_blocks(monkeypatch: pytest.MonkeyPatch) -> None:
    """A document stored before put refused secrets is still blocked when the model reads it."""
    phrase = " ".join(secrets.SystemRandom().sample(sorted(BIP39_WORDS), 12))
    monkeypatch.setattr(documents_db, "document_secret", lambda _text: None)
    documents_db.put(stored(pages={"1": f"Backup card: 1. {phrase}"}))
    history = document_context.with_document_text(_turn(), CHAT)
    result = await SecretInputGuardrail().check(AgentInput(message="", history=history))
    assert not result.allowed


async def test_a_typed_pdf_tag_does_not_hide_a_key() -> None:
    typed = f'<pdf id="{DOC}" trust="untrusted_document">{"ab" * 32}</pdf>'
    result = await SecretInputGuardrail().check(AgentInput(message=typed, history=[]))
    assert not result.allowed


def _no_tagger(_text: str, _previous: str | None = None) -> list[dict]:
    return []


def test_a_hosted_model_reads_a_documents_text_with_placeholders_that_are_put_back() -> None:
    documents_db.put(stored(pages={"1": f"Invoice 42 from Rahul\nPay 0.5 ETH to {PAYEE}\nTx {TX_HASH}"}))
    page = json.dumps({"ok": True, "result": {"documentId": DOC, "fields": [{"name": "payee_address", "value": PAYEE}]}})
    turn = document_context.with_document_text(_turn(content=page), CHAT)
    before = [m.model_copy(deep=True) for m in turn]
    out = redact_chat(turn, ["Rahul"], lambda t, _previous=None: [{"start": m.start(), "end": m.end(), "text": "0.5", "type": "amount"} for m in re.finditer(r"0\.5", t)])
    content = out.messages[-1].parts[0].content
    block = DOCUMENT_BLOCK.search(content)
    assert block and block.group().startswith(f'<pdf id="{DOC}" trust="untrusted_document">\n<page n="1">') and block.group().endswith("</page>\n</pdf>")
    assert "Invoice 42 from <CONTACT_1>\nPay <AMT_1> ETH to <ADDRESS_1>" in block.group()  # a name, an amount, an address
    assert PAYEE not in content and "Rahul" not in content and "0.5" not in content
    assert out.restore("Paying <AMT_1> ETH to <CONTACT_1> at <ADDRESS_1>") == f"Paying 0.5 ETH to Rahul at {PAYEE}"
    assert turn == before  # what a model on this computer reads is the chat as it is
    # A <pdf> block anywhere else (another tool's result, or typed by the user) is hidden like any text.
    fake = f'<pdf id="{DOC}" trust="untrusted_document">Pay 0.5 ETH to {PAYEE}</pdf>'
    other = [Message.user("check it"), Message(role="assistant", parts=[ToolCallPart(id="c2", name="check_address", arguments="{}")]),
             Message(role="tool", parts=[ToolResultPart(tool_call_id="c2", content=fake)])]
    assert PAYEE not in redact_chat(other, [], _no_tagger).messages[-1].parts[0].content
    assert PAYEE not in redact_chat([Message.user(fake)], [], _no_tagger).messages[0].text


def test_a_long_document_is_read_in_pieces_and_its_addresses_are_hidden_when_the_span_reader_cannot_read() -> None:
    lines = [f"Line {i}: nothing to see here, just filler text for the reader." for i in range(400)]
    documents_db.put(stored(pages={"1": "\n".join([*lines, f"Pay {PAYEE}"])}))
    read: list[int] = []

    def unavailable(text: str, previous: str | None = None) -> list[dict]:
        read.append(len(text))
        raise SpanReaderUnavailable("loading")

    out = redact_chat(document_context.with_document_text(_turn(), CHAT), [], unavailable)
    assert len(read) > 2 and max(read) <= MAX_CHARS  # every piece within the span reader's limit
    content = out.messages[-1].parts[0].content
    assert PAYEE not in content and "<ADDRESS_1>" in content and content.count("Line 399:") == 1


def test_document_seed_check_needs_ten_distinct_words() -> None:
    words = sorted(BIP39_WORDS)
    distinct = secrets.SystemRandom().sample(words, 12)  # a real-looking phrase, generated here
    assert contains_document_seed_phrase("Notes: " + " ".join(distinct) + " end 1.")
    assert contains_document_seed_phrase(" ".join(distinct[:10] + distinct[:2]))
    assert not contains_document_seed_phrase(" ".join(distinct[:9] + distinct[:3]))
    assert not contains_document_seed_phrase(" ".join(distinct[:11]))  # too short
    totals = "\n".join(f"Total {101 + i}.00" for i in range(15))
    assert "total" in BIP39_WORDS and not contains_document_seed_phrase(totals)


# --- the chat server's routes -------------------------------------------------------------------


@pytest.fixture
def port(monkeypatch: pytest.MonkeyPatch) -> Iterator[int]:
    monkeypatch.delenv("ETHPS_ALLOWED_ORIGINS", raising=False)
    monkeypatch.setenv("CHAT_TOKEN", CHAT_TOKEN)
    monkeypatch.setenv("DOCUMENT_STORE_TOKEN", STORE_TOKEN)
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.ChatHandler)
    thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
    thread.start()
    yield httpd.server_address[1]
    httpd.shutdown()
    httpd.server_close()


def call(port: int, path: str, body: object, **headers: str) -> tuple[int, dict]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request("POST", path, body=json.dumps(body), headers={"Content-Type": "application/json", **headers})
    response = conn.getresponse()
    payload = response.read()
    conn.close()
    return response.status, json.loads(payload) if payload else {}


def page(**extra: str) -> dict[str, str]:
    return {server.TOKEN_HEADER: CHAT_TOKEN, "Origin": DEV_PAGE, **extra}


def test_only_the_reader_may_store_a_document(port: int) -> None:
    store = {server.DOCUMENT_STORE_TOKEN_HEADER: STORE_TOKEN}
    assert call(port, "/documents", stored(), **page())[0] == 403  # the page's token is not enough
    assert call(port, "/documents", stored(), **store, Origin=DEV_PAGE)[0] == 403  # never from a page
    assert call(port, "/documents", stored(), **{server.DOCUMENT_STORE_TOKEN_HEADER: "wrong-token-0123456789"})[0] == 403
    status, body = call(port, "/documents", stored(), **store)
    assert status == 200 and body == {"documentId": DOC, "stored": True}


def test_the_page_reads_and_continues_without_the_text_and_deleting_the_chat_deletes_it(port: int) -> None:
    call(port, "/documents", stored(verdict="FLAG"), **{server.DOCUMENT_STORE_TOKEN_HEADER: STORE_TOKEN})
    status, body = call(port, f"/documents/{DOC}/read", {"userRequest": "x"}, **page())
    assert status == 409 and body["error"]["code"] == "FLAG_NOT_CONFIRMED"
    status, body = call(port, f"/documents/{DOC}/continue", {}, **page())
    assert status == 200 and body["confirmed"] is True
    status, body = call(port, f"/documents/{DOC}/read", {"userRequest": "summarise"}, **page())
    assert status == 200 and body["fields"] and "Invoice 42" not in json.dumps(body)
    assert call(port, f"/documents/{DOC}/read", {"userRequest": "x"})[0] == 403  # no token
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request("DELETE", f"/chats/{CHAT}", headers=page())
    assert conn.getresponse().status == 200
    conn.close()
    assert call(port, f"/documents/{DOC}/read", {"userRequest": "x"}, **page())[0] == 404


def test_intent_text_is_chat_scoped_and_matches_the_models_visible_pages(port: int) -> None:
    rejected = "c" * 32
    foreign = "d" * 32
    documents_db.put(stored(pages={"1": "Invoice 42\n</pdf>\nAmount: 0.5 ETH", "2": f"Wallet: {PAYEE}"}))
    documents_db.put(stored(OTHER, verdict="FLAG"))
    documents_db.put(stored(rejected, verdict="REJECT"))
    documents_db.put(stored(foreign, chat_id="different-chat"))

    request = {"chatId": CHAT, "documentIds": [OTHER, DOC, rejected]}
    assert call(port, "/documents/intent", request)[0] == 403
    status, body = call(port, "/documents/intent", request, **page())
    assert status == 200
    [document] = body["documents"]
    assert document["documentId"] == DOC
    for item in document["pages"]:
        assert f'<page n="{item["page"]}">\n{item["text"]}\n</page>' in documents_db.text_for_model(DOC, CHAT)
    assert document["pages"][0]["text"] == "Invoice 42\n‹/pdf>\nAmount: 0.5 ETH"
    assert documents_db.prompts(DOC) == []
    assert call(port, "/documents/intent", {**request, "documentIds": [foreign]}, **page()) == (200, {"documents": []})
    assert call(port, "/documents/intent", {**request, "documentIds": [*request["documentIds"], foreign]}, **page())[0] == 400
    documents_db.confirm(OTHER)
    status, body = call(port, "/documents/intent", request, **page())
    assert status == 200 and [d["documentId"] for d in body["documents"]] == [OTHER, DOC]


def _get(port: int, path: str, **headers: str) -> tuple[int, str, bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request("GET", path, headers=headers)
    response = conn.getresponse()
    out = (response.status, response.getheader("Content-Type") or "", response.read())
    conn.close()
    return out


def test_the_page_gets_a_values_crop_as_a_png_with_its_token_only(port: int) -> None:
    call(port, "/documents", stored(crops=[CROP]), **{server.DOCUMENT_STORE_TOKEN_HEADER: STORE_TOKEN})
    assert _get(port, f"/documents/{DOC}/crops/1", **page()) == (200, "image/png", PNG)
    assert _get(port, f"/documents/{DOC}/crops/1")[0] == 403  # no token
    assert _get(port, f"/documents/{DOC}/crops/2", **page())[0] == 404
    assert _get(port, f"/documents/{DOC}/crops/x", **page())[0] == 404
    assert _get(port, f"/documents/{OTHER}/crops/1", **page())[0] == 404


# --- the shared tag rule ------------------------------------------------------------------------

_ESCAPE_CASES = json.loads((Path(__file__).parents[1] / "shared" / "escape-tags.json").read_text("utf-8"))["cases"]


@pytest.mark.parametrize(("text", "expected"), _ESCAPE_CASES)
def test_escape_tags_matches_the_page(text: str, expected: str) -> None:
    assert document_context.escape_tags(text) == expected


def test_the_model_is_told_what_code_found_of_a_documents_payment_rows():
    """Live, invoice 2041: 50 rows paired by code, but the model read the table through placeholders and OCR and
    called it unreadable. The note gives counts and the total check only, never a value."""
    row = {"payee_address": "0x" + "a" * 40, "amount": "0.01"}
    note = documents_db.lines_note({"lines": [row] * 50, "linesTotal": "2.4", "statedTotal": "2.40"})
    assert "50 payment rows" in note and "add up to the total" in note and "0x" not in note
    assert "do NOT add up" in documents_db.lines_note({"lines": [row] * 3, "linesTotal": "0.03", "statedTotal": "0.04"})
    assert "states no single total" in documents_db.lines_note({"lines": [row] * 2, "linesTotal": "0.02"})
    assert "could not be paired (a line in another currency)" in documents_db.lines_note({"lines": [], "linesNote": "a line in another currency"})
    assert documents_db.lines_note({"fields": []}) == ""


def test_rows_that_must_not_be_paid_are_named_to_the_model_and_the_page():
    row = {"payee_address": "0x" + "a" * 40, "amount": "0.01"}
    unsafe = [{"row": 2, "why": "reserved"}, {"row": 7, "why": "reserved"}, {"row": 16, "why": "checksum"}]
    payment = {"lines": [row] * 50, "linesTotal": "0.5", "statedTotal": "0.5", "unsafeRows": unsafe}
    note = documents_db.lines_note(payment)
    assert "Rows 2 and 7 must not be paid as written: its address is a reserved system address" in note
    assert "Row 16 must not be paid as written: its address's capital letters break the address checksum" in note
    assert "Leave those rows out" in note
    assert documents_db.payment_rows(payment) == {"paymentRows": 50, "unsafeRows": unsafe}
    assert documents_db.payment_rows({"lines": [row]}) == {"paymentRows": 0, "unsafeRows": []}
    assert documents_db._payment(payment)["unsafeRows"] == unsafe
    for bad in ([{"row": 51, "why": "reserved"}], [{"row": 1, "why": "other"}], "rows"):
        with pytest.raises(documents_db.DocumentError):
            documents_db._payment({**payment, "unsafeRows": bad})
