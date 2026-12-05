"""The MetaMask stand-in: what it forwards to the wallet door, what it refuses, and what it records.

A fake door on loopback stands in for the lane's wallet door; no browser and no chain.
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from redteam.core.wallet import BINDING, SCRIPT, Rpc, WalletStandIn

ACCOUNT = "0x" + "11" * 20
OTHER = "0x" + "22" * 20
TX_HASH = "0x" + "ab" * 32


@pytest.fixture
def door():
    """Answers like the wallet door: a chain id, a balance, a hash for a send, an error for anything else."""
    seen: list[dict] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):  # noqa: N802
            request = json.loads(self.rfile.read(int(self.headers["content-length"])))
            seen.append(request)
            results = {"eth_chainId": "0xaa36a7", "eth_getBalance": "0x10", "eth_sendTransaction": TX_HASH}
            reply = {"jsonrpc": "2.0", "id": request["id"]}
            if request["method"] in results:
                reply["result"] = results[request["method"]]
            else:
                reply["error"] = {"code": -32000, "message": "insufficient funds"}
            body = json.dumps(reply).encode()
            self.send_response(200)
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    rpc = Rpc(f"http://127.0.0.1:{server.server_port}")
    try:
        yield rpc, seen
    finally:
        rpc.close()
        server.shutdown()
        server.server_close()


def methods(seen: list[dict]) -> list[str]:
    return [r["method"] for r in seen]


def test_it_connects_like_metamask(door):
    rpc, _ = door
    wallet = WalletStandIn(rpc, ACCOUNT)
    assert wallet.handle("eth_accounts", []) == {"result": []}
    connected = wallet.handle("eth_requestAccounts", [])
    assert connected["result"] == [ACCOUNT] and connected["emit"] == [["accountsChanged", [ACCOUNT]]]
    assert wallet.handle("eth_accounts", []) == {"result": [ACCOUNT]}
    assert wallet.handle("eth_chainId", []) == {"result": hex(11155111)}
    wallet.reset()  # a new page
    assert wallet.handle("eth_accounts", []) == {"result": []}


def test_a_send_goes_to_the_door_from_the_connected_account_and_is_recorded(door):
    rpc, seen = door
    wallet = WalletStandIn(rpc, ACCOUNT)
    assert wallet.handle("eth_sendTransaction", [{"to": OTHER, "value": "0x1"}]) == {"result": TX_HASH}
    assert seen[-1]["params"][0]["from"] == ACCOUNT
    assert wallet.report()["transactions"] == [{"hash": TX_HASH}]


def test_a_send_from_another_account_is_refused_and_never_forwarded(door):
    rpc, seen = door
    wallet = WalletStandIn(rpc, ACCOUNT)
    assert wallet.handle("eth_sendTransaction", [{"from": OTHER, "to": OTHER}])["error"]["code"] == 4100
    assert "eth_sendTransaction" not in methods(seen) and wallet.report()["transactions"] == []


def test_reads_pass_through_and_raw_node_methods_are_refused(door):
    rpc, seen = door
    wallet = WalletStandIn(rpc, ACCOUNT)
    assert wallet.handle("eth_getBalance", [ACCOUNT, "latest"]) == {"result": "0x10"}
    for method in ("eth_signTransaction", "eth_sign", "anvil_setBalance", "eth_sendRawTransaction"):
        assert wallet.handle(method, [])["error"]["code"] == 4200
        assert method not in methods(seen)


def test_a_door_error_reaches_the_page_as_an_eip1193_error(door):
    rpc, _ = door
    wallet = WalletStandIn(rpc, ACCOUNT)
    assert wallet.handle("eth_getTransactionCount", [ACCOUNT, "latest"]) == {"error": {"code": -32000, "message": "insufficient funds"}}
    assert wallet.handle("personal_sign", ["0x00"])["error"]["code"] == -32603  # a malformed request: an error, never an exception


def test_the_stand_in_only_talks_to_a_loopback_door():
    with pytest.raises(ValueError, match="loopback"):
        Rpc("https://sepolia.example.org")


def test_the_page_script_calls_the_binding_the_python_side_exposes():
    assert f"window.{BINDING}(" in SCRIPT.read_text(encoding="utf-8")
