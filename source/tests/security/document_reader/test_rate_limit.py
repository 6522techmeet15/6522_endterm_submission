"""New documents and links per minute (ethps.toml rate_limits.documents_per_min): the reader refuses
more with 429 RATE_LIMITED and Retry-After, before any sandbox job starts."""

import json

import pytest

from agent_core import settings
from tests.security.document_reader.fakes import ORIGIN, call, serve
from tests.security.document_reader.test_server import Clock, Runs, app, body, upload


@pytest.fixture(autouse=True)
def three_a_minute(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(settings.overrides, "rate_limits.documents_per_min", 3)


def link(port):
    return call(port, "POST", "/links", json.dumps({"url": "https://shop.example/"}).encode(),
                content_type="application/json")


def test_documents_over_the_limit_get_429_and_start_no_job():
    clock, runs = Clock(), Runs()
    with serve(app(now=clock, run=runs)) as port:
        for _ in range(3):
            assert upload(port)[0] == 200
        clock.t += 15
        status, headers, raw = upload(port)
    assert status == 429
    assert headers["Retry-After"] == "45"
    assert body(raw) == {"error": {"code": "RATE_LIMITED", "message": "Too many documents and links were checked in the last minute."}}
    assert len(runs.jobs) == 3  # the refused upload never reached the sandbox


def test_links_and_documents_share_the_limit_and_it_frees_up_after_a_minute():
    clock = Clock()
    with serve(app(now=clock)) as port:
        assert upload(port)[0] == 200
        assert link(port)[0] == 200
        assert upload(port)[0] == 200
        assert link(port)[0] == 429
        clock.t += 60
        assert link(port)[0] == 200


def test_the_page_can_read_the_refusal():
    with serve(app()) as port:
        for _ in range(3):
            upload(port, origin=ORIGIN)
        status, headers, _ = upload(port, origin=ORIGIN)
    assert status == 429
    assert headers["Access-Control-Allow-Origin"] == ORIGIN
