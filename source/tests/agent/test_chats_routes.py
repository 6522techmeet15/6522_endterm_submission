"""The chat server's /chats routes: only the page (token + allowed origin, JSON only) reads or writes chats."""

from __future__ import annotations

import http.client
import json
import threading
from collections.abc import Iterator
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

import chats_db
import server

TOKEN = "test-chat-token-0123456789"
DEV_PAGE = "http://localhost:5173"
ENTRY = {"id": "e1", "turnId": "t1", "at": 1, "kind": "user", "redacted": "pay Rahul 0.5 ETH", "status": "ok"}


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


def call(port: int, method: str, path: str, body: object = None, **headers: str | None) -> tuple[int, dict | None]:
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


def test_the_page_creates_fills_reads_renames_and_deletes_a_chat(port: int) -> None:
    status, chat = call(port, "POST", "/chats", {"id": "chat-1", "title": "Pay Rahul"})
    assert status == 200 and chat["entries"] == []
    assert call(port, "PUT", "/chats/chat-1/entries/e1", ENTRY) == (200, {"saved": True})
    assert call(port, "PATCH", "/chats/chat-1", {"title": "Rent", "renamed": True}) == (200, {"saved": True})
    status, chat = call(port, "GET", "/chats/chat-1")
    assert status == 200 and chat["title"] == "Rent" and chat["entries"] == [ENTRY]
    status, listed = call(port, "GET", "/chats")
    assert status == 200 and [c["id"] for c in listed["chats"]] == ["chat-1"]
    assert call(port, "DELETE", "/chats/chat-1") == (200, {"deleted": True})
    assert call(port, "GET", "/chats/chat-1")[0] == 404


def test_without_the_token_or_from_another_site_nothing_is_read_or_written(port: int) -> None:
    chats_db.create_chat("chat-1", "x")
    for headers in ({server.TOKEN_HEADER: None}, {server.TOKEN_HEADER: "wrong-token-0123456789"},
                    {"Origin": "https://evil.example"}):
        assert call(port, "GET", "/chats", **headers)[0] == 403
        assert call(port, "GET", "/chats/chat-1", **headers)[0] == 403
        assert call(port, "POST", "/chats", {"id": "chat-2", "title": "x"}, **headers)[0] == 403
        assert call(port, "PUT", "/chats/chat-1/entries/e1", ENTRY, **headers)[0] == 403
        assert call(port, "PATCH", "/chats/chat-1", {"title": "y"}, **headers)[0] == 403
        assert call(port, "DELETE", "/chats/chat-1", **headers)[0] == 403
    chat = chats_db.get_chat("chat-1")
    assert chat["title"] == "x" and chat["entries"] == [] and len(chats_db.list_chats()) == 1


def test_bad_requests_are_refused_and_change_nothing(port: int) -> None:
    chats_db.create_chat("chat-1", "x")
    assert call(port, "PUT", "/chats/chat-1/entries/e1", ENTRY, **{"Content-Type": "text/plain"})[0] == 415
    assert call(port, "PUT", "/chats/chat-1/entries/e1", "{not json")[0] == 400
    assert call(port, "PUT", "/chats/chat-1/entries/other", ENTRY)[0] == 400  # id differs from the address
    assert call(port, "PUT", "/chats/chat-1/entries/e1", {**ENTRY, "kind": "notice"})[0] == 400
    assert call(port, "PUT", "/chats/Bad!/entries/e1", ENTRY)[0] == 400
    assert call(port, "PUT", "/chats/chat-2/entries/e1", ENTRY)[0] == 404
    assert call(port, "POST", "/chats", {"id": "chat-1", "title": "x"})[0] == 409
    assert call(port, "PUT", "/chats/chat-1", ENTRY)[0] == 404
    assert call(port, "POST", "/chats/chat-1", ENTRY)[0] == 404
    assert chats_db.get_chat("chat-1")["entries"] == []


def test_the_preflight_allows_the_chat_methods(port: int) -> None:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request("OPTIONS", "/chats/chat-1", headers={"Origin": DEV_PAGE, "Access-Control-Request-Method": "PATCH"})
    response = conn.getresponse()
    allowed = response.getheader("Access-Control-Allow-Methods") or ""
    conn.close()
    assert response.status == 204 and all(m in allowed for m in ("PUT", "PATCH", "DELETE"))


def test_chat_contents_are_not_logged(port: int, caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level("INFO", logger="server")
    call(port, "POST", "/chats", {"id": "chat-1", "title": "Pay Rahul"})
    call(port, "PUT", "/chats/chat-1/entries/e1", ENTRY)
    call(port, "GET", "/chats/chat-1")
    assert "PUT /chats/<id>/entries/<id>: 200" in caplog.text
    assert "Rahul" not in caplog.text and "NAME_1" not in caplog.text
