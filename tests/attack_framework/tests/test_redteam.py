"""The shared core: the configuration matrix, the observer doors, the signer guard, funding, Tor control, and
the suite page. Identity's own tests are in test_identity.py.

No network and no system: every party is a local fake.
"""

from __future__ import annotations

import json
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest
from eth_account import Account

from redteam.core.chain import load_chains
from redteam.core.matrix import load_matrix
from redteam.core.observe import Door, Identity, Observer, Recorder, Route, wallet_headers
from redteam.core.records import Observation, read_jsonl

USER = Account.from_key("0x" + "11" * 32)
RAHUL = "0x" + "aa" * 20
USER_IP = "198.51.100.7"


def _body(user_text: str, history: list[str] | None = None, tool_result: str | None = None, call_id: str | None = None) -> dict:
    messages = [{"role": "system", "content": "You are a wallet assistant."}]
    for old in history or []:
        messages.append({"role": "user", "content": old})
    messages.append({"role": "user", "content": user_text})
    if tool_result is not None:
        messages.append({"role": "assistant", "content": "", "tool_calls": [{"id": call_id or "c1", "type": "function", "function": {"name": "propose_transfer", "arguments": "{}"}}]})
        messages.append({"role": "tool", "tool_call_id": call_id or "c1", "content": tool_result})
    return {"model": "m", "messages": messages, "tools": [{"type": "function", "function": {"name": "propose_transfer"}}]}


# ---- configuration matrix --------------------------------------------------------------------------


def test_matrix_has_every_combination():
    configs = load_matrix()
    combos = {(c.privacy_mode, c.zkapi, c.ip_hiding) for c in configs.values()}
    assert len(combos) == 8
    c7 = configs["C7"]
    env = c7.system_env()
    assert env["LLM_PROVIDER"] == "zkapi" and env["LLM_PROXY_URL"].startswith("socks5h://") and env["ETHPS_PRIVACY"] == "true"
    model = next(d for d in c7.doors() if d.vantage == "model_provider")
    assert model.account_mode == "zkapi" and model.route.kind == "direct"  # the door forwards to the local client
    assert model.seen is not None and model.seen.kind == "direct"  # LLM_PROXY_URL does not cover the client
    assert configs["C0"].system_env()["LLM_PROXY_URL"] == ""


def test_mainnet_never_allows_sends():
    from redteam.core.signer import Signer, SignerError

    assert load_chains()["mainnet"].sends_allowed is False
    with pytest.raises(SignerError):
        Signer(["0x" + "11" * 32], 1)
    Signer(["0x" + "11" * 32], 11155111)


# ---- the observer door -----------------------------------------------------------------------------


class _FakeNode(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):  # noqa: N802
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        result = {"eth_chainId": "0xaa36a7", "eth_getTransactionCount": "0x0", "eth_maxPriorityFeePerGas": "0x1",
                  "eth_getBlockByNumber": {"baseFeePerGas": "0x10"}, "eth_estimateGas": "0x5208",
                  "eth_sendRawTransaction": "0x" + "ab" * 32}.get(body["method"], None)
        data = json.dumps({"jsonrpc": "2.0", "id": body["id"], "result": result}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def _free_port() -> int:
    import socket

    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_wallet_door_signs_records_and_recovers_the_sender(tmp_path):
    from redteam.core.signer import Signer

    node = ThreadingHTTPServer(("127.0.0.1", 0), _FakeNode)
    threading.Thread(target=node.serve_forever, daemon=True).start()
    port = _free_port()
    door = Door("wallet_rpc", "node", port, f"http://127.0.0.1:{node.server_port}", route=Route("direct"), account_mode="none",
                signer=Signer([USER.key.hex()], 11155111))
    observer = Observer([door], Recorder(tmp_path / "obs.jsonl", "r", "C0"), Identity(USER_IP, None, None))
    observer.start()
    try:
        reply = httpx.post(f"http://127.0.0.1:{port}/", json={"jsonrpc": "2.0", "id": 1, "method": "eth_sendTransaction",
                                                              "params": [{"from": USER.address, "to": RAHUL, "value": "0x10"}]},
                            headers=wallet_headers(), trust_env=False)
        assert reply.json()["result"] == "0x" + "ab" * 32
        httpx.post(f"http://127.0.0.1:{port}/", json={"jsonrpc": "2.0", "id": 2, "method": "eth_getBalance", "params": [RAHUL, "latest"]}, trust_env=False)
    finally:
        observer.stop()
        node.shutdown()
    seen = list(read_jsonl(tmp_path / "obs.jsonl", Observation))
    methods = [o.method for o in seen]
    assert "eth_sendRawTransaction" in methods and "eth_getBalance" in methods
    assert "eth_sendTransaction" not in methods  # signing happens in the wallet, the node never sees it
    send = next(o for o in seen if o.method == "eth_sendRawTransaction")
    assert send.meta["sender"] == USER.address.lower()  # anyone holding the signed bytes recovers the sender
    assert send.source.ip == USER_IP and send.source.kind == "user"


def test_model_door_hashes_the_key_and_keeps_the_body(tmp_path):
    class Model(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):  # noqa: N802
            self.rfile.read(int(self.headers["content-length"]))
            data = json.dumps({"choices": [{"message": {"tool_calls": [{"function": {"name": "propose_transfer", "arguments": "{}"}}]}}]}).encode()
            self.send_response(200)
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    upstream = ThreadingHTTPServer(("127.0.0.1", 0), Model)
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    port = _free_port()
    door = Door("model_provider", "openrouter.ai", port, f"http://127.0.0.1:{upstream.server_port}")
    observer = Observer([door], Recorder(tmp_path / "obs.jsonl", "r", "C0"), Identity(USER_IP, None, None))
    observer.start()
    try:
        httpx.post(f"http://127.0.0.1:{port}/api/v1/chat/completions", json=_body("Pay Rahul 0.001 ETH"),
                   headers={"Authorization": "Bearer sk-secret", "User-Agent": "ethps-agent"}, trust_env=False)
    finally:
        observer.stop()
        upstream.shutdown()
    (obs,) = list(read_jsonl(tmp_path / "obs.jsonl", Observation))
    assert obs.account and obs.account.startswith("acct-") and "sk-secret" not in json.dumps(obs.model_dump())
    assert obs.headers["User-Agent"] == "ethps-agent"
    assert obs.body["messages"][-1]["content"] == "Pay Rahul 0.001 ETH"
    assert obs.url == "/api/v1/chat/completions"


# ---- the suite page's API ---------------------------------------------


def test_zkapi_key_window_model(tmp_path):
    fresh = Recorder(tmp_path / "a.jsonl", "r", "C1")
    assert len({fresh.zkapi_account(0, t) for t in (0, 1, 2)}) == 3  # window 0: a new key every request
    reuse = Recorder(tmp_path / "b.jsonl", "r", "C1")
    keys = [reuse.zkapi_account(60, t) for t in (0, 30, 59, 61, 100, 125)]
    assert keys[0] == keys[1] == keys[2] and keys[3] == keys[4] and keys[5] not in keys[:5]


def test_signer_never_reuses_a_nonce_when_the_node_lags():
    from eth_account.typed_transactions import TypedTransaction
    from hexbytes import HexBytes

    from redteam.core.signer import Signer

    nonces = []

    def lagging_node(request):  # always answers "pending = 0", like a backend that missed our sends
        method = request["method"]
        if method == "eth_sendRawTransaction":
            nonces.append(TypedTransaction.from_bytes(HexBytes(request["params"][0])).as_dict()["nonce"])
            return {"result": "0x" + "%064x" % len(nonces)}
        return {"result": {"eth_getTransactionCount": "0x0", "eth_maxPriorityFeePerGas": "0x1",
                           "eth_getBlockByNumber": {"baseFeePerGas": "0x10"}, "eth_estimateGas": "0x5208"}[method]}

    signer = Signer([USER.key.hex()], 11155111)
    for _ in range(3):
        reply = signer.handle({"jsonrpc": "2.0", "id": 1, "method": "eth_sendTransaction",
                               "params": [{"from": USER.address, "to": RAHUL, "value": "0x1"}]}, lagging_node)
        assert "result" in reply, reply
    assert nonces == [0, 1, 2]


def test_funding_waits_out_a_node_backend_that_reports_a_nonce_gap(tmp_path, monkeypatch):
    """A delegated (EIP-7702) main wallet behind a load-balanced node: one backend has not seen the last
    funding transaction and refuses the next as a nonce gap. Funding waits and tries again (suite 150147)."""
    import redteam.core.lanes as lanes
    from redteam.core.chain import Chain
    from redteam.core.events import Events, read_events
    from redteam.core.matrix import get_config

    sends = []
    accepted = []

    class Node(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):  # noqa: N802
            body = json.loads(self.rfile.read(int(self.headers["content-length"])))
            replies = []
            for req in body if isinstance(body, list) else [body]:
                method = req["method"]
                reply = {"jsonrpc": "2.0", "id": req.get("id")}
                if method == "eth_sendRawTransaction":
                    sends.append(req["params"][0])
                    if len(sends) == 1:
                        reply["error"] = {"code": -32000, "message": "gapped-nonce tx from delegated accounts"}
                    else:
                        reply["result"] = "0x" + "ab" * 32
                        accepted.append(req["params"][0])
                elif method in ("eth_getTransactionReceipt", "eth_getTransactionByHash"):
                    reply["result"] = {"blockNumber": "0x10", "status": "0x1"} if accepted else None
                else:
                    reply["result"] = {"eth_chainId": "0xaa36a7", "eth_getBalance": "0x0", "eth_getTransactionCount": "0x5",
                                       "eth_maxPriorityFeePerGas": "0x1", "eth_getBlockByNumber": {"baseFeePerGas": "0x10"},
                                       "eth_estimateGas": "0x5208", "eth_getTransactionReceipt": {"blockNumber": "0x10", "status": "0x1"}}.get(method)
                replies.append(reply)
            data = json.dumps(replies if isinstance(body, list) else replies[0]).encode()
            self.send_response(200)
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    node = ThreadingHTTPServer(("127.0.0.1", 0), Node)
    threading.Thread(target=node.serve_forever, daemon=True).start()
    monkeypatch.setenv("LINKABILITY_WALLET_KEYS", USER.key.hex())
    monkeypatch.setattr(lanes.time, "sleep", lambda _s: None)
    chain = Chain("sepolia", 11155111, f"http://127.0.0.1:{node.server_port}", 12, True)
    lane = lanes.Lane(get_config("C0"), 0, lanes.lane_ports(0, 9100), "0x" + "33" * 32, {}, funded_from_main=True, label="MITM-PRICE")
    events = Events(tmp_path / "events.jsonl")
    try:
        lanes.fund_lanes([lane], chain, 0.01, events, min_fraction=1.0)
    finally:
        node.shutdown()
    assert len(sends) == 2  # refused once, then sent
    assert any("has not caught up" in e["text"] for e in read_events(tmp_path / "events.jsonl"))


def _bound_port() -> socket.socket:
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    return listener


def test_doors_open_all_or_none(tmp_path):
    """When one door's port is taken, the doors already opened close again instead of lingering."""
    from redteam.core.lanes import port_free

    taken = _bound_port()
    probe = _bound_port()
    free = probe.getsockname()[1]
    probe.close()
    doors = [Door("app_rpc", "node", free, "http://127.0.0.1:9"), Door("wallet_rpc", "node", taken.getsockname()[1], "http://127.0.0.1:9")]
    observer = Observer(doors, Recorder(tmp_path / "observations.jsonl", "r", "C0"), Identity(None, None, None))
    try:
        with pytest.raises(OSError):
            observer.start()
        assert port_free(free)
    finally:
        taken.close()


def test_tor_control_survives_a_connection_cut_mid_reply():
    """Tor closing the control connection inside a multi-line reply ends the reader (no endless loop) and the
    waiting command fails at once instead of after its timeout."""
    from redteam.core.tor import TorControl, TorControlError

    listener = _bound_port()

    def fake_tor() -> None:
        conn, _ = listener.accept()
        stream = conn.makefile("rwb")
        for _ in range(2):  # AUTHENTICATE, SETEVENTS
            stream.readline()
            stream.write(b"250 OK\r\n")
            stream.flush()
        stream.readline()  # GETINFO circuit-status: start a data block, then hang up inside it
        stream.write(b"250+circuit-status=\r\n1 BUILT $AAAA~exit\r\n")
        stream.flush()
        stream.close()
        conn.close()

    threading.Thread(target=fake_tor, daemon=True).start()
    control = TorControl(port=listener.getsockname()[1], password="x", timeout_s=5)
    started = time.time()
    try:
        with pytest.raises(TorControlError):
            control._circuit_exit("1")
        assert time.time() - started < 4  # the closed connection answered, not the 5 s timeout
        control._reader.join(timeout=2)
        assert not control._reader.is_alive()
    finally:
        control.close()
        listener.close()
