"""Session keys held by the chat server (session_keys.py, #386): generated and stored on this computer,
never returned to or logged for the page. The server signs the transaction or the EIP-712 message the
page built; the private key never leaves. Both the module and its /session-keys routes are tested.
"""

from __future__ import annotations

import http.client
import json
import threading
from collections.abc import Iterator
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest
from eth_account import Account

import server
import session_keys

TOKEN = "test-chat-token-0123456789"
DEV_PAGE = "http://localhost:5173"
ACCOUNT = "0x" + "ab" * 20
CHAIN = 11155111


@pytest.fixture(autouse=True)
def data_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Keys go to a throwaway folder, not the developer's real user data folder."""
    monkeypatch.setattr(session_keys.settings, "DATA_DIR", tmp_path)
    return tmp_path


def _typed_data(chain: int = CHAIN) -> dict:
    """A delegation-ticket EIP-712 message in the shape the page sends (viem: no EIP712Domain in types)."""
    return {
        "domain": {"name": "DelegationManager", "version": "1", "chainId": chain, "verifyingContract": "0x" + "33" * 20},
        "types": {
            "Caveat": [{"name": "enforcer", "type": "address"}, {"name": "terms", "type": "bytes"}],
            "Delegation": [
                {"name": "delegate", "type": "address"},
                {"name": "delegator", "type": "address"},
                {"name": "authority", "type": "bytes32"},
                {"name": "caveats", "type": "Caveat[]"},
                {"name": "salt", "type": "uint256"},
            ],
        },
        "primaryType": "Delegation",
        "message": {
            "delegate": "0x" + "44" * 20,
            "delegator": "0x" + "55" * 20,
            "authority": "0x" + "00" * 32,
            "caveats": [{"enforcer": "0x" + "66" * 20, "terms": "0xdeadbeef"}],
            "salt": "0x" + "0f" * 32,  # a uint256 arriving as a 0x-hex string, as a bigint would serialise
        },
    }


def _transaction(chain: int = CHAIN) -> dict:
    return {
        "to": "0x" + "77" * 20, "value": "0x5", "data": "0xabcd", "nonce": "0x0",
        "gas": "0x5208", "maxFeePerGas": "0x3b9aca00", "maxPriorityFeePerGas": "0x3b9aca00", "chainId": chain,
    }


# --------------------------------------------------------------------------- the module

def test_create_stores_the_key_0600_and_returns_only_public_info(data_dir: Path) -> None:
    info = session_keys.create(ACCOUNT, CHAIN)
    assert set(info) == {"address", "account", "chainId", "createdAt"}
    assert "privateKey" not in info and info["account"] == ACCOUNT.lower() and info["chainId"] == CHAIN
    path = data_dir / "session-keys" / f"{CHAIN}-{ACCOUNT.lower()}.json"
    assert path.is_file() and (path.stat().st_mode & 0o777) == 0o600
    assert "privateKey" in json.loads(path.read_text())  # the key is on disk, just never handed out


def test_info_list_and_remove(data_dir: Path) -> None:
    assert session_keys.info(ACCOUNT, CHAIN) is None
    created = session_keys.create(ACCOUNT, CHAIN)
    assert session_keys.info(ACCOUNT, CHAIN) == created
    assert [k["address"] for k in session_keys.list_all()] == [created["address"]]
    assert "privateKey" not in session_keys.list_all()[0]
    assert session_keys.remove(ACCOUNT, CHAIN) is True
    assert session_keys.remove(ACCOUNT, CHAIN) is False
    assert session_keys.info(ACCOUNT, CHAIN) is None


def test_create_replaces_an_existing_key(data_dir: Path) -> None:
    first = session_keys.create(ACCOUNT, CHAIN)
    second = session_keys.create(ACCOUNT, CHAIN)
    assert first["address"] != second["address"]
    assert [k["address"] for k in session_keys.list_all()] == [second["address"]]


def test_sign_transaction_recovers_to_the_session_address(data_dir: Path) -> None:
    info = session_keys.create(ACCOUNT, CHAIN)
    out = session_keys.sign_transaction(ACCOUNT, CHAIN, _transaction())
    assert set(out) == {"raw", "hash"} and out["raw"].startswith("0x")
    assert Account.recover_transaction(out["raw"]).lower() == info["address"].lower()


def test_sign_typed_data_recovers_to_the_session_address(data_dir: Path) -> None:
    from eth_account.messages import encode_typed_data

    info = session_keys.create(ACCOUNT, CHAIN)
    td = _typed_data()
    out = session_keys.sign_typed_data(ACCOUNT, CHAIN, td)
    assert out["signature"].startswith("0x")
    full = {
        "types": {**td["types"], "EIP712Domain": session_keys._domain_types(td["domain"])},
        "domain": td["domain"],
        "primaryType": "Delegation",
        "message": session_keys._coerce(td["message"], "Delegation", td["types"]),
    }
    recovered = Account.recover_message(encode_typed_data(full_message=full), signature=out["signature"])
    assert recovered.lower() == info["address"].lower()


@pytest.mark.parametrize("account", ["", "0x123", "not-an-address", "0x" + "zz" * 20, 123])
def test_a_bad_account_is_refused(account: object) -> None:
    with pytest.raises(session_keys.SessionKeyError) as e:
        session_keys.create(account, CHAIN)
    assert e.value.status == 400


@pytest.mark.parametrize("chain", [0, -1, True, "11155111", 2**40])
def test_a_bad_chain_is_refused(chain: object) -> None:
    with pytest.raises(session_keys.SessionKeyError) as e:
        session_keys.create(ACCOUNT, chain)
    assert e.value.status == 400


def test_signing_without_a_key_is_404(data_dir: Path) -> None:
    with pytest.raises(session_keys.SessionKeyError) as e:
        session_keys.sign_transaction(ACCOUNT, CHAIN, _transaction())
    assert e.value.status == 404


def test_a_transaction_for_another_chain_is_refused(data_dir: Path) -> None:
    session_keys.create(ACCOUNT, CHAIN)
    with pytest.raises(session_keys.SessionKeyError) as e:
        session_keys.sign_transaction(ACCOUNT, CHAIN, _transaction(chain=1))
    assert e.value.status == 400


def test_typed_data_for_another_chain_is_refused(data_dir: Path) -> None:
    session_keys.create(ACCOUNT, CHAIN)
    with pytest.raises(session_keys.SessionKeyError) as e:
        session_keys.sign_typed_data(ACCOUNT, CHAIN, _typed_data(chain=1))
    assert e.value.status == 400


def test_a_transaction_missing_a_field_is_refused(data_dir: Path) -> None:
    session_keys.create(ACCOUNT, CHAIN)
    tx = _transaction()
    del tx["gas"]
    with pytest.raises((session_keys.SessionKeyError, KeyError)):
        session_keys.sign_transaction(ACCOUNT, CHAIN, tx)


# --------------------------------------------------------------------------- the routes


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
    return response.status, (json.loads(payload) if payload else None)


def test_routes_create_info_list_sign_and_remove(port: int) -> None:
    assert call(port, "GET", "/session-keys") == (200, {"keys": []})
    status, body = call(port, "POST", "/session-keys/create", {"account": ACCOUNT, "chainId": CHAIN})
    assert status == 200 and set(body["key"]) == {"address", "account", "chainId", "createdAt"}
    address = body["key"]["address"]

    status, body = call(port, "POST", "/session-keys/info", {"account": ACCOUNT, "chainId": CHAIN})
    assert status == 200 and body["key"]["address"] == address

    status, body = call(port, "GET", "/session-keys")
    assert status == 200 and [k["address"] for k in body["keys"]] == [address]

    status, body = call(port, "POST", "/session-keys/sign-transaction", {"account": ACCOUNT, "chainId": CHAIN, "transaction": _transaction()})
    assert status == 200 and Account.recover_transaction(body["raw"]).lower() == address.lower()

    status, body = call(port, "POST", "/session-keys/sign-typed-data", {"account": ACCOUNT, "chainId": CHAIN, "typedData": _typed_data()})
    assert status == 200 and body["signature"].startswith("0x")

    assert call(port, "POST", "/session-keys/remove", {"account": ACCOUNT, "chainId": CHAIN}) == (200, {"removed": True})


def test_a_route_never_returns_the_private_key(port: int) -> None:
    for path, body in [
        ("/session-keys/create", {"account": ACCOUNT, "chainId": CHAIN}),
        ("/session-keys/info", {"account": ACCOUNT, "chainId": CHAIN}),
        ("/session-keys/sign-transaction", {"account": ACCOUNT, "chainId": CHAIN, "transaction": _transaction()}),
    ]:
        _, got = call(port, "POST", path, body)
        assert "privateKey" not in json.dumps(got)
    _, listed = call(port, "GET", "/session-keys")
    assert "privateKey" not in json.dumps(listed)


def test_routes_refuse_a_missing_token(port: int) -> None:
    status, _ = call(port, "GET", "/session-keys", **{server.TOKEN_HEADER: None})
    assert status == 403
    status, _ = call(port, "POST", "/session-keys/create", {"account": ACCOUNT, "chainId": CHAIN}, **{server.TOKEN_HEADER: None})
    assert status == 403


def test_routes_refuse_a_foreign_origin(port: int) -> None:
    status, _ = call(port, "POST", "/session-keys/create", {"account": ACCOUNT, "chainId": CHAIN}, Origin="https://evil.example")
    assert status == 403


def test_an_unknown_action_is_404(port: int) -> None:
    status, _ = call(port, "POST", "/session-keys/do-something", {"account": ACCOUNT, "chainId": CHAIN})
    assert status == 404


def test_a_bad_request_body_is_a_client_error(port: int) -> None:
    status, _ = call(port, "POST", "/session-keys/create", {"account": "nope", "chainId": CHAIN})
    assert status == 400
    status, _ = call(port, "POST", "/session-keys/sign-transaction", {"account": ACCOUNT, "chainId": CHAIN, "transaction": {"to": "0x" + "77" * 20}})
    assert status in (400, 404)  # 404 if no key yet, 400 for missing fields once created
