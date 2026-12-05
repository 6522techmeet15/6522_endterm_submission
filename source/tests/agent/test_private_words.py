"""The user's always-private words: kept in general.db behind /private-words (only the page reads or replaces
them) and hidden as "[PRIVATE]" everywhere a hosted model reads the chat."""

import http.client
import json
import threading
from collections.abc import Iterator
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

import private_words_db
import server
from agent_core.messages import Message, TextPart, ToolCallPart
from span_reader.redaction import redact_chat

TOKEN = "test-chat-token-0123456789"
DEV_PAGE = "http://localhost:5173"


@pytest.fixture(autouse=True)
def db_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / "general.db"
    monkeypatch.setenv("GENERAL_DB", str(path))
    return path


@pytest.fixture
def port(monkeypatch: pytest.MonkeyPatch) -> Iterator[int]:
    monkeypatch.delenv("ETHPS_ALLOWED_ORIGINS", raising=False)
    monkeypatch.setenv("CHAT_TOKEN", TOKEN)
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.ChatHandler)
    threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
    yield httpd.server_address[1]
    httpd.shutdown()
    httpd.server_close()


def call(port: int, method: str, body: object = None, **headers: str | None):
    sent: dict[str, str | None] = {server.TOKEN_HEADER: TOKEN, "Origin": DEV_PAGE, **headers}
    if body is not None:
        sent.setdefault("Content-Type", "application/json")
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request(method, "/private-words", body=None if body is None else json.dumps(body), headers={k: v for k, v in sent.items() if v is not None})
    response = conn.getresponse()
    payload = response.read()
    conn.close()
    return response.status, json.loads(payload) if payload else None


# --- The database module ------------------------------------------------------------------------


def test_words_are_kept_trimmed_in_order_without_duplicates() -> None:
    assert private_words_db.load() == []
    assert private_words_db.replace(["  Acme   Corp ", "Sharma", "sharma", "Pune"]) == 3
    assert private_words_db.load() == ["Acme Corp", "Sharma", "Pune"]
    assert private_words_db.replace([]) == 0
    assert private_words_db.load() == []


@pytest.mark.parametrize(
    "words",
    [
        "Sharma",  # not a list
        ["x"],  # too short
        ["12345"],  # no letter
        ["a" * 41],  # too long
        ["two\nlines"],
        ["ETH"],  # a word the assistant must read
        [3],
        ["w" + str(i) for i in range(101)],
    ],
)
def test_a_bad_list_is_refused_whole(words: object) -> None:
    private_words_db.replace(["Sharma"])
    with pytest.raises(private_words_db.PrivateWordsError):
        private_words_db.replace(words)
    assert private_words_db.load() == ["Sharma"]


# --- The endpoint -------------------------------------------------------------------------------


def test_the_page_reads_and_replaces_the_words(port: int) -> None:
    assert call(port, "GET") == (200, {"words": []})
    assert call(port, "POST", {"words": ["Sharma", "Acme Corp"]}) == (200, {"saved": True, "count": 2})
    assert call(port, "GET") == (200, {"words": ["Sharma", "Acme Corp"]})


def test_a_bad_request_is_refused_and_nothing_changes(port: int) -> None:
    call(port, "POST", {"words": ["Sharma"]})
    status, body = call(port, "POST", {"words": ["ETH"]})
    assert status == 400 and "reserved" in body["error"]
    assert call(port, "POST", {"names": []})[0] == 400
    assert call(port, "GET") == (200, {"words": ["Sharma"]})


def test_only_the_page_reaches_the_words(port: int) -> None:
    private_words_db.replace(["Sharma"])
    assert call(port, "GET", **{server.TOKEN_HEADER: "wrong-token-0123456789"})[0] == 403
    assert call(port, "GET", Origin="https://evil.example")[0] == 403
    assert call(port, "POST", {"words": []}, Origin="https://evil.example")[0] == 403
    assert private_words_db.load() == ["Sharma"]


# --- What a hosted model reads ------------------------------------------------------------------


def no_tagger(text: str, previous: str | None = None) -> list[dict]:
    return []


def test_private_words_are_hidden_in_messages_tool_results_documents_and_earlier_answers() -> None:
    chat = [
        Message.user("I work at Acme Corp; send Mr. Sharma's share. Acme corp pays on Friday."),
        Message(role="assistant", parts=[ToolCallPart(id="c1", name="read_document", arguments='{"note": "from sharma"}')]),
        Message.tool_result("c1", 'Payslip <pdf name="p.pdf"><page n="1">Employer: ACME  Corp, Pune</page></pdf> for Sharma'),
        Message(role="assistant", parts=[TextPart(text="Your payslip from Acme Corp in Pune is for sharma.")]),
        Message.user("thanks"),
    ]
    r = redact_chat(chat, [], no_tagger, ["Sharma", "Acme Corp", "Pune"])
    assert r.messages[0].text == "I work at [PRIVATE]; send Mr. [PRIVATE]'s share. [PRIVATE] pays on Friday."
    assert json.loads(r.messages[1].parts[0].arguments) == {"note": "from [PRIVATE]"}
    assert r.messages[2].parts[0].content == 'Payslip <pdf name="p.pdf"><page n="1">Employer: [PRIVATE], [PRIVATE]</page></pdf> for [PRIVATE]'
    assert r.messages[3].parts[0].text == "Your payslip from [PRIVATE] in [PRIVATE] is for [PRIVATE]."
    assert "Sharma" not in r.values.values()  # hidden, never put back


def test_a_private_word_inside_a_longer_word_or_a_saved_contacts_name_is_left_to_them() -> None:
    chat = [Message.user("pay Rahul Sharma, not Sharmaji or pune.eth")]
    r = redact_chat(chat, ["Rahul Sharma"], no_tagger, ["Sharma", "Pune"])
    assert r.messages[0].text == "pay <CONTACT_1>, not Sharmaji or <ENS_1>"
