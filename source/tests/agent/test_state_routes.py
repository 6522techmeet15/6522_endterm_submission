"""The chat server's /state routes: only the page (token + allowed origin, JSON only) reads or writes its
saved values, and only under the allow-listed keys, each with its size limit."""

from __future__ import annotations

import http.client
import json
import threading
from collections.abc import Iterator
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

import server
import state_db

TOKEN = "test-chat-token-0123456789"
DEV_PAGE = "http://localhost:5173"
PROPOSALS = "ethps.proposals.v1"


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


def call(
    port: int, method: str, path: str, body: object = None, **headers: str | None
) -> tuple[int, dict | None]:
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


def test_the_page_saves_reads_replaces_and_removes_values(port: int) -> None:
    assert call(port, "GET", "/state") == (200, {"values": {}})
    assert call(port, "PUT", f"/state/{PROPOSALS}", {"value": "[1]"}) == (200, {"saved": True})
    assert call(port, "PUT", f"/state/{PROPOSALS}", {"value": "[2]"}) == (200, {"saved": True})
    assert call(port, "PUT", "/state/ethps.limit-orders.sepolia.v1", {"value": "[]"}) == (
        200,
        {"saved": True},
    )
    status, body = call(port, "GET", "/state")
    assert status == 200 and body == {
        "values": {PROPOSALS: "[2]", "ethps.limit-orders.sepolia.v1": "[]"}
    }
    assert call(port, "DELETE", f"/state/{PROPOSALS}") == (200, {"deleted": True})
    assert call(port, "DELETE", f"/state/{PROPOSALS}") == (200, {"deleted": False})
    assert call(port, "GET", "/state")[1] == {"values": {"ethps.limit-orders.sepolia.v1": "[]"}}


def test_without_the_token_or_from_another_site_nothing_is_read_or_written(port: int) -> None:
    state_db.put(PROPOSALS, "[1]")
    for headers in (
        {server.TOKEN_HEADER: None},
        {server.TOKEN_HEADER: "wrong-token-0123456789"},
        {"Origin": "https://evil.example"},
    ):
        assert call(port, "GET", "/state", **headers)[0] == 403
        assert call(port, "PUT", f"/state/{PROPOSALS}", {"value": "[]"}, **headers)[0] == 403
        assert call(port, "DELETE", f"/state/{PROPOSALS}", **headers)[0] == 403
    assert state_db.load_all() == {PROPOSALS: "[1]"}


def test_only_known_keys_and_values_within_their_limit_are_saved(port: int) -> None:
    assert call(port, "PUT", "/state/ethps.contacts.v1.sepolia", {"value": "[]"})[0] == 404
    assert call(port, "PUT", "/state/ethps.limit-orders.Bad!.v1", {"value": "[]"})[0] == 404
    assert call(port, "DELETE", "/state/other")[0] == 404
    assert call(port, "PUT", "/state/ethps.automation.enabled.v1", {"value": "x" * 11})[0] == 413
    assert call(port, "PUT", "/state/ethps.automation.enabled.v1", {"value": True})[0] == 400
    assert (
        call(
            port,
            "PUT",
            "/state/ethps.automation.enabled.v1",
            {"value": "on"},
            **{"Content-Type": "text/plain"},
        )[0]
        == 415
    )
    assert call(port, "PUT", "/state/ethps.automation.enabled.v1", "{not json")[0] == 400
    assert call(port, "PATCH", "/state/ethps.automation.enabled.v1", {"value": "on"})[0] == 404
    assert call(port, "PUT", "/state", {"value": "on"})[0] == 404
    assert state_db.load_all() == {}


def test_values_and_unknown_keys_are_not_logged(
    port: int, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level("INFO", logger="server")
    call(port, "PUT", "/state/ethps.wallet-source.v1", {"value": "secret-looking-value"})
    call(port, "PUT", "/state/name-from-the-request", {"value": "x"})
    call(port, "GET", "/state")
    assert "PUT /state/ethps.wallet-source.v1: 200" in caplog.text
    assert "PUT /state/<unknown>: 404" in caplog.text
    assert "secret-looking-value" not in caplog.text and "name-from-the-request" not in caplog.text


def test_the_spending_budgets_are_saved_and_strict_privacy_is_not(port: int) -> None:
    # The budgets and what was sent against them (#108); strict privacy was removed (#216).
    assert call(port, "PUT", "/state/ethps.budgets.v1", {"value": "{}"}) == (200, {"saved": True})
    assert call(port, "PUT", "/state/ethps.spending.v1", {"value": "{}"}) == (200, {"saved": True})
    assert call(port, "PUT", "/state/ethps.strict-privacy.v1", {"value": "on"})[0] == 404
    assert state_db.load_all() == {"ethps.budgets.v1": "{}", "ethps.spending.v1": "{}"}
