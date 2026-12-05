"""Tests use the committed ethps.toml only, never a developer's ethps.local.toml."""

import os
import sys

os.environ["ETHPS_IGNORE_LOCAL_SETTINGS"] = "1"

import pytest

from agent_core.providers import egress


@pytest.fixture(autouse=True)
def _not_fallen_back(monkeypatch):
    """Each test starts as if no request had gone directly, and with no remembered proxy status."""
    monkeypatch.setattr(egress, "_went_direct", False)
    monkeypatch.setattr(egress, "_status", None)
    monkeypatch.setattr(egress, "_proxy_failed", False)


@pytest.fixture(autouse=True)
def _no_socks_user_name_probe(monkeypatch):
    """No test asks a real proxy whether it takes SOCKS user names (#259): a Tor running on the
    developer's machine would change the proxy addresses the tests expect. test_egress_isolation
    asks fake proxies on purpose."""
    monkeypatch.setattr(egress, "accepts_user_names", lambda host, port: False)


@pytest.fixture(autouse=True)
def _no_cached_readings():
    """Each test reads with the tagger it sets up: no reading cached by an earlier test (span_reader/model.py _cache)."""
    from span_reader import model

    model.clear_cache()


@pytest.fixture(autouse=True)
def _no_labels(monkeypatch):
    """/chat labels every request with the real span tagger and contacts database; tests of the chat
    server get only the code finders, with no contacts, unless they put redacted_chat back
    (test_server_origin does)."""
    server = sys.modules.get("server")
    if server is not None:
        from span_reader.redaction import redact_chat

        monkeypatch.setattr(server, "redacted_chat", lambda messages, _network: redact_chat(messages, [], lambda _text, _previous=None: []))
