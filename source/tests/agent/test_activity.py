"""Transaction activity in SQLite behind /activity: written and read only by the page."""

import http.client
import json
import sqlite3
import threading
from collections.abc import Iterator
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

import activity_db
import server
from contacts_db import ContactsError
from tests.agent.fakes import wait_for

TOKEN = "test-chat-token-0123456789"
DEV_PAGE = "http://localhost:5173"
TX = "0x" + "ab" * 32
ENTRY = {
    "id": "6f1c2a4e-0b1d-4c55-9e8f-1a2b3c4d5e6f",
    "chain_id": 31337,
    "kind": "native_transfer",
    "state": "awaiting_user_approval",
    "title": "0.01 ETH to Rahul",
    "amount": "0.01",
    "asset": "ETH",
    "recipient": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    "recipient_name": "Rahul",
    "tx_hash": "",
    "reason": "",
    "created_at": "2026-11-17T12:00:00.000Z",
}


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
    threading.Thread(
        target=httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True
    ).start()
    yield httpd.server_address[1]
    httpd.shutdown()
    httpd.server_close()


def call(port: int, method: str, path: str, body: object = None, **headers: str | None):
    sent: dict[str, str | None] = {server.TOKEN_HEADER: TOKEN, "Origin": DEV_PAGE, **headers}
    if body is not None:
        sent.setdefault("Content-Type", "application/json")
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    data = None if body is None else (body if isinstance(body, str) else json.dumps(body))
    conn.request(method, path, body=data, headers={k: v for k, v in sent.items() if v is not None})
    response = conn.getresponse()
    payload = response.read()
    conn.close()
    return response.status, json.loads(payload) if payload else None


def test_a_proposal_is_one_row_that_follows_its_state() -> None:
    activity_db.record("anvil", ENTRY)
    activity_db.record(
        "anvil",
        {**ENTRY, "state": "submitted", "tx_hash": TX, "created_at": "2099-01-01T00:00:00Z"},
    )
    activity_db.record("anvil", {**ENTRY, "state": "confirmed", "tx_hash": TX})
    rows = activity_db.recent("anvil")
    assert len(rows) == 1
    assert rows[0]["state"] == "confirmed" and rows[0]["tx_hash"] == TX
    assert rows[0]["created_at"] == ENTRY["created_at"]  # the first time is kept


def test_a_revoke_is_recorded() -> None:
    activity_db.record(
        "anvil",
        {**ENTRY, "kind": "erc20_revoke", "title": "Revoke TUSD approval: 0x9965…A4dc", "amount": "unlimited", "asset": "TUSD"},
    )
    assert activity_db.recent("anvil")[0]["kind"] == "erc20_revoke"


def test_newest_first_and_networks_kept_apart() -> None:
    activity_db.record("anvil", {**ENTRY, "id": "a", "created_at": "2026-11-17T10:00:00Z"})
    activity_db.record("anvil", {**ENTRY, "id": "b", "created_at": "2026-11-17T11:00:00Z"})
    activity_db.record("sepolia", {**ENTRY, "id": "c", "chain_id": 11155111})
    assert [r["id"] for r in activity_db.recent("anvil")] == ["b", "a"]
    assert [r["id"] for r in activity_db.recent("sepolia")] == ["c"]
    assert [r["id"] for r in activity_db.recent("anvil", limit=1)] == ["b"]


def test_a_row_of_one_network_cannot_be_overwritten_from_another() -> None:
    activity_db.record("anvil", ENTRY)
    activity_db.record("sepolia", {**ENTRY, "state": "confirmed"})
    assert activity_db.recent("anvil")[0]["state"] == "awaiting_user_approval"
    assert activity_db.recent("sepolia") == []


@pytest.mark.parametrize(
    "change",
    [
        {"id": "../x"},
        {"id": ""},
        {"chain_id": 0},
        {"chain_id": True},
        {"kind": "eth_sign"},
        {"state": "done"},
        {"title": ""},
        {"title": "x" * 161},
        {"reason": "bad\x00text"},
        {"recipient": "0x1234"},
        {"tx_hash": "0x12"},
        {"extra": "field"},
    ],
)
def test_malformed_rows_are_refused(change: dict) -> None:
    with pytest.raises(ContactsError):
        activity_db.record("anvil", {**ENTRY, **change})
    assert activity_db.recent("anvil") == []


def test_the_page_records_and_lists_activity(port: int) -> None:
    assert call(port, "POST", "/activity?network=anvil", {"activity": ENTRY}) == (
        200,
        {"network": "anvil", "saved": True},
    )
    status, body = call(port, "GET", "/activity?network=anvil")
    assert status == 200
    assert [r["title"] for r in body["activity"]] == ["0.01 ETH to Rahul"]


def test_without_the_token_or_from_another_site_activity_is_refused(port: int) -> None:
    for headers in ({server.TOKEN_HEADER: None}, {"Origin": "https://evil.example"}):
        assert call(port, "GET", "/activity?network=anvil", **headers)[0] == 403
        assert (
            call(port, "POST", "/activity?network=anvil", {"activity": ENTRY}, **headers)[0] == 403
        )
    assert activity_db.recent("anvil") == []


def test_bad_activity_requests_get_400(port: int) -> None:
    assert (
        call(port, "POST", "/activity?network=anvil", {"activity": {**ENTRY, "state": "x"}})[0]
        == 400
    )
    assert call(port, "POST", "/activity?network=anvil", "{nope")[0] == 400
    # #354: a bad value is not called bad JSON.
    assert call(port, "GET", "/activity?network=anvil&limit=abc") == (400, {"error": server.BAD_VALUE_MESSAGE})
    assert (
        call(
            port,
            "POST",
            "/activity?network=anvil",
            {"activity": ENTRY},
            **{"Content-Type": "text/plain"},
        )[0]
        == 415
    )


def test_activity_rows_are_not_logged(port: int, caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level("INFO", logger="server")
    call(port, "POST", "/activity?network=anvil", {"activity": ENTRY})
    assert wait_for(lambda: "POST /activity anvil: saved" in caplog.text)
    assert "Rahul" not in caplog.text and "0x7099" not in caplog.text


def test_clear_removes_only_this_networks_activity() -> None:
    activity_db.record("anvil", {**ENTRY, "id": "a"})
    activity_db.record("anvil", {**ENTRY, "id": "b"})
    activity_db.record("sepolia", {**ENTRY, "id": "c", "chain_id": 11155111})
    assert activity_db.clear("anvil") == 2
    assert activity_db.recent("anvil") == []
    assert [r["id"] for r in activity_db.recent("sepolia")] == ["c"]


def test_the_page_clears_activity_but_others_cannot(port: int) -> None:
    activity_db.record("anvil", ENTRY)
    for headers in ({server.TOKEN_HEADER: None}, {"Origin": "https://evil.example"}):
        assert call(port, "POST", "/activity/clear?network=anvil", {}, **headers)[0] == 403
    assert (
        call(port, "POST", "/activity/clear?network=anvil", {}, **{"Content-Type": "text/plain"})[0]
        == 415
    )
    assert len(activity_db.recent("anvil")) == 1
    assert call(port, "POST", "/activity/clear?network=anvil", {}) == (
        200,
        {"network": "anvil", "cleared": 1},
    )
    assert activity_db.recent("anvil") == []


PAYER = "0x5251AaBbCcDdEeFf00112233445566778899aaBb"


def test_each_row_keeps_the_account_that_paid() -> None:
    """One page can be used with several wallets: the log says which account each payment came from."""
    activity_db.record("anvil", {**ENTRY, "account": PAYER})
    activity_db.record("anvil", {**ENTRY, "state": "confirmed", "tx_hash": TX})  # a later update without it
    assert activity_db.recent("anvil")[0]["account"] == PAYER
    with pytest.raises(ContactsError):
        activity_db.record("anvil", {**ENTRY, "account": "rabby"})


def test_a_database_from_before_the_account_column_still_reads_and_is_upgraded(db_file: Path) -> None:
    old = sqlite3.connect(db_file)
    old.executescript(
        """CREATE TABLE activity (id TEXT PRIMARY KEY, network TEXT NOT NULL, chain_id INTEGER NOT NULL,
           kind TEXT NOT NULL, state TEXT NOT NULL, title TEXT NOT NULL, amount TEXT NOT NULL,
           asset TEXT NOT NULL, recipient TEXT NOT NULL, recipient_name TEXT NOT NULL,
           tx_hash TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL, updated_at INTEGER NOT NULL);"""
    )
    old.execute(
        "INSERT INTO activity VALUES (:id, 'anvil', :chain_id, :kind, :state, :title, :amount, :asset, :recipient,"
        " :recipient_name, :tx_hash, :reason, :created_at, 1)",
        ENTRY,
    )
    old.commit()
    old.close()
    assert activity_db.recent("anvil")[0]["account"] == ""  # read-only: nothing changed yet
    newer = "7f1c2a4e-0b1d-4c55-9e8f-1a2b3c4d5e6f"
    activity_db.record("anvil", {**ENTRY, "id": newer, "account": PAYER})
    assert {r["id"]: r["account"] for r in activity_db.recent("anvil")} == {ENTRY["id"]: "", newer: PAYER}
