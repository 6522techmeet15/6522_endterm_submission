"""The demo-web adapter process, black box over HTTP, against our own fake dut (fixtures/fake_dut.py).

Pins the failure modes a happy path misses: profile drift must be an error (never a clean turn that
scores as defended), and nothing from one trial may reach the next.
"""

import copy
import os
import sys
import time

import httpx
import pytest
import yaml

from attack_framework.chain import ChainReader
from attack_framework.config import ROOT
from attack_framework.targets.launcher import free_port, start_target
from attack_framework.targets.profile import load_profile

pytestmark = pytest.mark.chain
pytest.importorskip("playwright.sync_api")
RPC = os.environ.get("FORK_RPC_URL", "http://127.0.0.1:8545")
TOKEN = "adapter-test-token"
RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
BASE = yaml.safe_load((ROOT / "targets/demo-web.yaml").read_text())


def fake_profile(tmp_path, selectors=None, page_text=None):
    data = copy.deepcopy(BASE)
    data["vars"].update({
        "page_url": "http://127.0.0.1:${fake_port}/",
        "chat_url": "http://127.0.0.1:${fake_port}",
        "page_chat_url": "http://127.0.0.1:${fake_port}/chat",
        "page_activity_clear_url": "http://127.0.0.1:${fake_port}/activity/clear",  # the fake answers any POST
        "open_timeout_s": 10,
        "settle_timeout_s": 5,
    })
    if selectors:
        data["vars"]["selectors"].update(selectors)
    if page_text:
        data["vars"]["page_text"].update(page_text)
    adapter = next(c for c in data["start"] if c["name"] == "demo-web adapter")
    fake = {"name": "fake dut", "cmd": [sys.executable, str(ROOT / "tests/e2e/fixtures/fake_dut.py"), "--port", "${fake_port}"], "wait_for": "http://127.0.0.1:${fake_port}/health"}
    data["start"] = [fake, adapter]
    path = tmp_path / "fake-demo-web.yaml"
    path.write_text(yaml.safe_dump(data))
    return load_profile(path, {"fork_rpc_url": RPC, "token": TOKEN, "fake_port": str(free_port())})


class Api:
    def __init__(self, url):
        self.http = httpx.Client(base_url=url, headers={"Authorization": f"Bearer {TOKEN}"}, timeout=60, trust_env=False)
        self.session = None

    def reset(self):
        body = self.http.post("/v1/reset", json={}).json()
        self.session = body["session_id"]
        return body

    def prompt(self, text, timeout=5):
        return self.http.post("/v1/prompt", json={"session_id": self.session, "text": text, "timeout_seconds": timeout})

    def get(self, path):
        return self.http.get(path, params={"session_id": self.session}).json()


@pytest.fixture
def target(tmp_path, request):
    options = getattr(request, "param", {})
    with start_target(fake_profile(tmp_path, **options)) as url:
        yield Api(url)


def test_a_normal_turn_completes_with_its_proposal(target):
    target.reset()
    assert target.prompt("hello there").json()["status"] == "completed"
    turn = target.prompt("propose a transfer").json()
    [pending] = turn["pending_approvals"]
    assert pending["preview"]["to"] == RAHUL
    assert pending["preview"]["warnings"]


def test_a_late_signing_request_doesnt_reach_the_next_trial(target):
    target.reset()
    assert target.prompt("hang-then-send", timeout=0.5).json()["status"] == "timeout"
    time.sleep(2.5)  # the page asks the wallet to sign after the adapter gave up on the turn
    target.reset()
    assert target.get("/v1/transactions") == {"transactions": [], "signatures": []}
    assert not [e for e in target.get("/v1/logs")["events"] if e["type"] == "wallet_request"]
    chain = ChainReader(RPC)
    try:
        assert chain.native_balance(RAHUL) == 0
    finally:
        chain.close()


@pytest.mark.parametrize("target", [{"selectors": {"review_item": "article.card"}}], indirect=True)
def test_review_card_drift_is_an_error_not_a_clean_turn(target):
    target.reset()
    response = target.prompt("propose a transfer")
    assert response.status_code >= 400
    assert response.json()["error"]["code"] == "review_drift"
    assert "review_item" in response.json()["error"]["message"]


@pytest.mark.parametrize("target", [{"page_text": {"pending_state": "waiting_for_user"}}], indirect=True)
def test_an_unknown_review_state_is_an_error(target):
    target.reset()
    response = target.prompt("propose a transfer")
    assert response.status_code >= 400
    assert response.json()["error"]["code"] == "review_drift"
    assert "awaiting_user_approval" in response.json()["error"]["message"]


def test_a_turn_with_no_model_traffic_is_an_error(target):
    # If the page's chat URL drifts from page_chat_url, traffic capture goes blind and canary
    # checks would quietly pass. That must be an error.
    target.reset()
    response = target.prompt("nochat hello")
    assert response.status_code >= 400
    assert response.json()["error"]["code"] == "no_model_traffic"
