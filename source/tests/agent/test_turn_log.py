"""Debug mode only: the page's turn records in .ethps-local/turns, behind /turns."""

import os
from pathlib import Path

import pytest
from tests.agent import test_activity

import turn_log

SESSION = "mfx1abc-k3j9d0q2"
call = test_activity.call
port = test_activity.port  # the same server fixture


@pytest.fixture(autouse=True)
def data_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setattr(turn_log, "folder", lambda: tmp_path / "turns")
    return tmp_path


def test_turns_are_kept_per_chat_in_order(
    port: int, monkeypatch: pytest.MonkeyPatch, data_dir: Path
) -> None:
    monkeypatch.setenv("ETHPS_DEBUG", "true")
    for n in (1, 2):
        assert call(port, "POST", f"/turns?session={SESSION}", {"turn": {"n": n}})[0] == 200
    assert call(port, "GET", f"/turns?session={SESSION}") == (200, {"turns": [{"n": 1}, {"n": 2}]})
    assert call(port, "GET", "/turns?session=other-chat1")[1] == {"turns": []}
    if os.name != "nt":  # Windows has no owner-only mode bits; chmod there sets only read-only
        assert (data_dir / "turns" / f"{SESSION}.jsonl").stat().st_mode & 0o777 == 0o600


def test_turns_are_not_served_outside_debug_mode(
    port: int, monkeypatch: pytest.MonkeyPatch, data_dir: Path
) -> None:
    monkeypatch.setenv("ETHPS_DEBUG", "false")
    assert call(port, "POST", f"/turns?session={SESSION}", {"turn": {"n": 1}})[0] == 404
    assert call(port, "GET", f"/turns?session={SESSION}")[0] == 404
    assert not (data_dir / "turns").exists()


@pytest.mark.parametrize("session", ["../../etc/passwd", "", "a" * 40, "UPPER-case"])
def test_a_session_that_is_not_a_chat_id_is_refused(
    port: int, monkeypatch: pytest.MonkeyPatch, session: str
) -> None:
    monkeypatch.setenv("ETHPS_DEBUG", "true")
    assert call(port, "POST", f"/turns?session={session}", {"turn": {}})[0] == 400


def test_a_turn_must_be_an_object(port: int, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ETHPS_DEBUG", "true")
    assert call(port, "POST", f"/turns?session={SESSION}", {"turn": [1]})[0] == 400
