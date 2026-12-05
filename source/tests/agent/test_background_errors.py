"""Work the server starts without waiting for (the model warm-up, closing an old provider) logs its failure
by the error's type only (#349)."""

import concurrent.futures
import logging
import threading
from typing import Any

import pytest

import server


async def _fails() -> None:
    raise ConnectionError("sk-or-secret-key in the message")


async def _works() -> None:
    return None


def _finished(future: concurrent.futures.Future[Any]) -> None:
    """Waits until the logging callback has run: callbacks run in the order they were added, after result()
    may already have returned."""
    done = threading.Event()
    future.add_done_callback(lambda _: done.set())
    assert done.wait(timeout=5)


def test_a_failed_background_task_is_logged_by_its_type_only(caplog: pytest.LogCaptureFixture) -> None:
    with caplog.at_level(logging.WARNING, logger="server"):
        future = server._in_background(_fails(), "model warm-up")
        _finished(future)
        with pytest.raises(ConnectionError):
            future.result()
    lines = [r.getMessage() for r in caplog.records if r.name == "server"]
    assert lines == ["model warm-up failed: ConnectionError"]
    assert "secret" not in caplog.text


def test_a_background_task_that_works_logs_nothing(caplog: pytest.LogCaptureFixture) -> None:
    with caplog.at_level(logging.WARNING, logger="server"):
        _finished(server._in_background(_works(), "model warm-up"))
    assert [r for r in caplog.records if r.name == "server"] == []
