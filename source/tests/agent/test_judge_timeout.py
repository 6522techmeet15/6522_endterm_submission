"""A /judge model call that runs past its time, or whose page left, is cancelled, and debug mode never answers an
empty error (#348, #423)."""

import asyncio
import concurrent.futures
import threading
import time

import pytest

import server


def test_a_call_past_its_time_is_cancelled() -> None:
    started, cancelled = threading.Event(), threading.Event()

    async def slow_model_call() -> None:
        started.set()
        try:
            await asyncio.sleep(60)
        except asyncio.CancelledError:
            cancelled.set()
            raise

    with pytest.raises(concurrent.futures.TimeoutError):
        server._on_loop(slow_model_call(), timeout=0.2)
    assert started.is_set()
    assert cancelled.wait(timeout=5), "the model call kept running after the timeout"


def test_a_call_in_time_returns_its_answer() -> None:
    async def quick() -> str:
        return "answer"

    assert server._on_loop(quick(), timeout=5) == "answer"


def test_a_call_whose_page_left_is_cancelled() -> None:
    started, cancelled = threading.Event(), threading.Event()

    async def slow_model_call() -> None:
        started.set()
        try:
            await asyncio.sleep(60)
        except asyncio.CancelledError:
            cancelled.set()
            raise

    with pytest.raises(server._PageLeft):
        server._on_loop(slow_model_call(), timeout=30, page_left=started.is_set)
    assert cancelled.wait(timeout=5), "the model call kept running after the page left"


def test_a_call_that_fails_with_its_own_timeout_fails_at_once() -> None:
    # Its TimeoutError is the call's failure, not the wait running out: no waiting on until the deadline.
    async def times_out() -> None:
        raise TimeoutError("model server")

    started = time.monotonic()
    with pytest.raises(TimeoutError, match="model server"):
        server._on_loop(times_out(), timeout=30, page_left=lambda: False)
    assert time.monotonic() - started < 5


def test_an_error_with_no_text_shows_its_type() -> None:
    assert server._error_text(TimeoutError()) == "TimeoutError"
    assert server._error_text(concurrent.futures.TimeoutError()) == "TimeoutError"
    assert server._error_text(ValueError("bad reply")) == "bad reply"
