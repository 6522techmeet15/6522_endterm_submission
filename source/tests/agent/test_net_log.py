"""The debug network log (agent_core/net_log.py): exact bodies and addresses, never a key."""

import httpx
import pytest

from agent_core import net_log


@pytest.fixture
def debug_on(monkeypatch):
    monkeypatch.setattr(net_log, "enabled", lambda: True)
    net_log._entries.clear()


def test_records_an_outgoing_request_with_its_exact_bodies_and_no_key(debug_on):
    transport = httpx.MockTransport(lambda request: httpx.Response(200, json={"result": "0x1"}, headers={"Set-Cookie": "s=1"}))
    with httpx.Client(transport=transport, event_hooks=net_log.hooks("RPC node", "direct", sync=True)) as client:
        client.post("https://node.example/v1?key=SECRET&x=1", json={"method": "eth_chainId"}, headers={"Authorization": "Bearer SECRET"})
    [entry] = net_log.since(0)
    assert entry["service"] == "RPC node" and entry["route"] == "direct" and entry["status"] == 200
    assert entry["request_body"] == {"method": "eth_chainId"}
    assert entry["response_body"] == {"result": "0x1"}
    assert entry["host"] == "node.example"
    assert "SECRET" not in repr(entry)


async def test_async_hooks_record_too(debug_on):
    transport = httpx.MockTransport(lambda request: httpx.Response(200, text="plain"))
    async with httpx.AsyncClient(transport=transport, event_hooks=net_log.hooks("Model", "through proxy socks5h://127.0.0.1:9050")) as client:
        await client.get("http://127.0.0.1:11434/api/tags")
    [entry] = net_log.since(0)
    assert entry["response_body"] == "plain" and entry["route"].startswith("through proxy")


def test_nothing_is_kept_outside_debug_mode(monkeypatch):
    monkeypatch.setattr(net_log, "enabled", lambda: False)
    net_log._entries.clear()
    net_log.inbound("Chat server", "GET", "/health", ("127.0.0.1", 5), ("127.0.0.1", 8000), 200)
    assert net_log.since(0) == []

