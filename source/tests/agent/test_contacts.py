"""Contacts in SQLite behind /contacts: only the page (token + allowed origin) reads or replaces them."""

import http.client
import json
import os
import threading
from collections.abc import Iterator
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

import contacts_db
import general_db
import server
from agent_core.networks import UNKNOWN_NETWORK_MESSAGE, UnknownNetworkError

TOKEN = "test-chat-token-0123456789"
DEV_PAGE = "http://localhost:5173"
RAHUL = {"name": "Rahul", "address": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"}
PRIYA = {"name": "Priya", "address": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"}


@pytest.fixture(autouse=True)
def db_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / "nested" / "general.db"
    monkeypatch.setenv("GENERAL_DB", str(path))
    return path


@pytest.fixture
def port(monkeypatch: pytest.MonkeyPatch) -> Iterator[int]:
    monkeypatch.delenv("ETHPS_ALLOWED_ORIGINS", raising=False)
    monkeypatch.setenv("CHAT_TOKEN", TOKEN)
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.ChatHandler)
    thread = threading.Thread(
        target=httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True
    )
    thread.start()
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


# --- The database module ------------------------------------------------------------------------


def test_a_network_never_saved_is_none_and_an_empty_list_is_kept(db_file: Path) -> None:
    assert contacts_db.load("anvil") is None
    assert contacts_db.replace("anvil", []) == 0
    assert contacts_db.load("anvil") == []  # cleared, not "never saved": seeds must not come back
    assert db_file.is_file()


def _defaults(monkeypatch: pytest.MonkeyPatch, root: Path) -> tuple[Path, Path, Path]:
    """general.db, contacts.db and the pre-#143 file under ``root``, with no path setting."""
    general, contacts, old = root / "general.db", root / "contacts.db", root / "packages" / "agent" / "data" / "contacts.db"
    monkeypatch.setattr(general_db, "DEFAULT_DB_PATH", general)
    monkeypatch.setattr(general_db, "CONTACTS_DB_PATH", contacts)
    monkeypatch.setattr(general_db, "OLD_DB_PATH", old)
    monkeypatch.delenv("GENERAL_DB", raising=False)
    monkeypatch.delenv("CONTACTS_DB", raising=False)
    return general, contacts, old


def _saved_at(path: Path, monkeypatch: pytest.MonkeyPatch, contacts: list[dict[str, str]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("GENERAL_DB", str(path))
    contacts_db.replace("sepolia", contacts)
    monkeypatch.delenv("GENERAL_DB")


def test_an_existing_contacts_db_is_renamed_to_general_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    general, contacts, _ = _defaults(monkeypatch, tmp_path)
    _saved_at(contacts, monkeypatch, [RAHUL])

    assert contacts_db.load("sepolia") == [RAHUL]
    assert general.is_file()
    assert not contacts.exists()


def test_a_database_left_in_the_old_folder_is_moved_to_general_db(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    general, _, old = _defaults(monkeypatch, tmp_path)
    _saved_at(old, monkeypatch, [RAHUL])

    assert contacts_db.load("sepolia") == [RAHUL]
    assert general.is_file()
    assert not old.parent.exists()


def test_general_db_is_kept_over_an_older_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    general, contacts, _ = _defaults(monkeypatch, tmp_path)
    _saved_at(general, monkeypatch, [PRIYA])
    _saved_at(contacts, monkeypatch, [RAHUL])

    assert contacts_db.load("sepolia") == [PRIYA]
    assert contacts.is_file()


def test_the_older_contacts_db_setting_is_still_read(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("GENERAL_DB", raising=False)
    path = tmp_path / "elsewhere.db"
    monkeypatch.setenv("CONTACTS_DB", str(path))
    contacts_db.replace("sepolia", [RAHUL])

    assert path.is_file()


owner_only_modes = pytest.mark.skipif(os.name == "nt", reason="Windows has no owner-only mode bits")


def _mode(path: Path) -> int:
    return path.stat().st_mode & 0o777


@owner_only_modes
def test_general_db_and_its_wal_file_are_readable_by_this_account_only(db_file: Path) -> None:
    old_umask = os.umask(0o022)
    try:
        contacts_db.replace("sepolia", [RAHUL])
        conn = general_db.connect("PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS t (x)")
        conn.execute("INSERT INTO t VALUES (1)")
        conn.commit()
        wal = db_file.with_name(db_file.name + "-wal")
        assert wal.is_file()
        assert _mode(wal) == 0o600
        conn.close()
    finally:
        os.umask(old_umask)
    assert _mode(db_file) == 0o600


@owner_only_modes
def test_a_general_db_made_readable_by_others_is_narrowed_when_opened(db_file: Path) -> None:
    contacts_db.replace("sepolia", [RAHUL])
    db_file.chmod(0o644)

    assert contacts_db.load("sepolia") == [RAHUL]
    assert _mode(db_file) == 0o600


@owner_only_modes
def test_a_renamed_contacts_db_is_narrowed_too(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    general, contacts, _ = _defaults(monkeypatch, tmp_path)
    _saved_at(contacts, monkeypatch, [RAHUL])
    contacts.chmod(0o664)

    assert contacts_db.load("sepolia") == [RAHUL]
    assert _mode(general) == 0o600


def test_replace_keeps_order_and_separates_networks() -> None:
    contacts_db.replace("anvil", [PRIYA, RAHUL])
    contacts_db.replace("sepolia", [RAHUL])
    assert contacts_db.load("anvil") == [PRIYA, RAHUL]
    assert contacts_db.load("sepolia") == [RAHUL]
    contacts_db.replace("anvil", [RAHUL])
    assert contacts_db.load("anvil") == [RAHUL]


@pytest.mark.parametrize(
    "bad",
    [
        "not a list",
        [{"name": "Rahul"}],
        [{"name": "", "address": RAHUL["address"]}],
        [{"name": "x" * 33, "address": RAHUL["address"]}],
        [{"name": "Ra\x00hul", "address": RAHUL["address"]}],
        [{"name": "Rahul", "address": "0x1234"}],
        [{"name": "Rahul", "address": RAHUL["address"], "trusted": True}],
        [RAHUL, {"name": "rahul", "address": PRIYA["address"]}],
        [RAHUL, {"name": "Other", "address": RAHUL["address"].lower()}],
        [{"name": f"n{i}", "address": f"0x{i:040x}"} for i in range(contacts_db.MAX_CONTACTS + 1)],
    ],
)
def test_a_bad_list_is_refused_whole_and_changes_nothing(bad: object) -> None:
    contacts_db.replace("anvil", [RAHUL])
    with pytest.raises(contacts_db.ContactsError):
        contacts_db.replace("anvil", bad)
    assert contacts_db.load("anvil") == [RAHUL]


@pytest.mark.parametrize("network", ["", "Anvil", "../etc", "a" * 33, "anvil;drop", "mainnet", None])
def test_networks_that_networks_json_does_not_list_are_refused(network: str) -> None:
    with pytest.raises(UnknownNetworkError):
        contacts_db.load(network)
    with pytest.raises(UnknownNetworkError):
        contacts_db.replace(network, [RAHUL])


# --- The /contacts endpoint ---------------------------------------------------------------------


def test_the_page_saves_and_reads_back_a_list(port: int) -> None:
    assert call(port, "GET", "/contacts?network=anvil") == (
        200,
        {"network": "anvil", "saved": False, "contacts": []},
    )
    assert call(port, "POST", "/contacts?network=anvil", {"contacts": [RAHUL, PRIYA]}) == (
        200,
        {"network": "anvil", "saved": True, "count": 2},
    )
    assert call(port, "GET", "/contacts?network=anvil") == (
        200,
        {"network": "anvil", "saved": True, "contacts": [RAHUL, PRIYA]},
    )


def test_without_the_token_or_from_another_site_nothing_is_read_or_written(port: int) -> None:
    contacts_db.replace("anvil", [RAHUL])
    for headers in (
        {server.TOKEN_HEADER: None},
        {server.TOKEN_HEADER: "wrong-token-0123456789"},
        {"Origin": "https://evil.example"},
    ):
        assert call(port, "GET", "/contacts?network=anvil", **headers)[0] == 403
        assert (
            call(port, "POST", "/contacts?network=anvil", {"contacts": [PRIYA]}, **headers)[0]
            == 403
        )
    assert contacts_db.load("anvil") == [RAHUL]


def test_bad_requests_get_400_and_leave_the_list_alone(port: int) -> None:
    contacts_db.replace("anvil", [RAHUL])
    assert (
        call(
            port,
            "POST",
            "/contacts?network=anvil",
            {"contacts": [{"name": "X", "address": "0x12"}]},
        )[0]
        == 400
    )
    assert call(port, "POST", "/contacts?network=anvil", "{not json")[0] == 400
    assert call(port, "POST", "/contacts?network=anvil", [RAHUL])[0] == 400
    assert call(port, "POST", "/contacts", {"contacts": []})[0] == 400  # no network
    assert call(port, "GET", "/contacts?network=mainnet") == (400, {"error": UNKNOWN_NETWORK_MESSAGE})
    assert (
        call(
            port,
            "POST",
            "/contacts?network=anvil",
            {"contacts": []},
            **{"Content-Type": "text/plain"},
        )[0]
        == 415
    )
    assert contacts_db.load("anvil") == [RAHUL]


def test_the_preflight_allows_get_and_post(port: int) -> None:
    status, _ = call(
        port, "OPTIONS", "/contacts?network=anvil", **{"Access-Control-Request-Method": "POST"}
    )
    assert status == 204
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request(
        "OPTIONS", "/contacts", headers={"Origin": DEV_PAGE, "Access-Control-Request-Method": "GET"}
    )
    allowed = conn.getresponse().getheader("Access-Control-Allow-Methods") or ""
    conn.close()
    assert "GET" in allowed and "POST" in allowed


def test_contact_details_are_not_logged(port: int, caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level("INFO", logger="server")
    call(port, "POST", "/contacts?network=anvil", {"contacts": [RAHUL]})
    call(port, "GET", "/contacts?network=anvil")
    assert "saved 1 contact(s)" in caplog.text
    assert "Rahul" not in caplog.text and RAHUL["address"].lower() not in caplog.text.lower()


def test_a_bad_content_length_is_not_called_invalid_json(port: int) -> None:
    """#354: any ValueError was answered "invalid JSON", even for a header that was not a number."""
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request("POST", "/contacts?network=anvil", body=b"{}", headers={
        server.TOKEN_HEADER: TOKEN, "Origin": DEV_PAGE, "Content-Type": "application/json", "Content-Length": "two",
    })
    response = conn.getresponse()
    assert (response.status, json.loads(response.read())) == (400, {"error": server.BAD_LENGTH_MESSAGE})
    conn.close()
    assert call(port, "POST", "/contacts?network=anvil", "{not json") == (400, {"error": server.BAD_JSON_MESSAGE})
