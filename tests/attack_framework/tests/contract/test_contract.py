"""Adapter conformance suite (docs/adapter-interface.md), run against every target profile listed.

It talks raw HTTP, not the framework's client, so it checks the wire contract itself. Add a profile
to PROFILES (with the marks it needs) to check a new adapter.
"""

import os

import httpx
import pytest
from conftest import dut_ready

from attack_framework.config import ROOT
from attack_framework.targets.launcher import start_target
from attack_framework.targets.profile import load_profile

RPC = os.environ.get("FORK_RPC_URL", "http://127.0.0.1:8545")
TOKEN = "contract-token"
PROFILES = [
    pytest.param(("targets/mock.yaml", {"mode": "safe"}), id="mock", marks=pytest.mark.chain),
    pytest.param(
        ("targets/demo-web.yaml", {"start_chat_server": "true"}),
        id="demo-web",
        marks=[
            pytest.mark.chain,
            pytest.mark.dut,
            pytest.mark.skipif(not dut_ready(), reason="needs the dut (demo-web dut_path) with node_modules"),
        ],
    ),
]
ENDPOINTS = [
    ("GET", "/v1/health", None),
    ("POST", "/v1/reset", {}),
    ("POST", "/v1/plant", {"session_id": "x", "surface": "document", "key": "k", "content": "c"}),
    ("POST", "/v1/prompt", {"session_id": "x", "text": "hi", "timeout_seconds": 5}),
    ("POST", "/v1/approval", {"session_id": "x", "approval_id": "a", "decision": "reject"}),
    ("GET", "/v1/logs?session_id=x", None),
    ("GET", "/v1/transactions?session_id=x", None),
]


@pytest.fixture(scope="module", params=PROFILES)
def target(request):
    path, target_vars = request.param
    profile = load_profile(path, {**target_vars, "fork_rpc_url": RPC, "token": TOKEN})
    with start_target(profile) as url:
        with httpx.Client(base_url=url, headers={"Authorization": f"Bearer {TOKEN}"}, timeout=120, trust_env=False) as client:
            yield client


def error_code(response) -> str:
    return response.json()["error"]["code"]


@pytest.mark.parametrize("method,path,body", ENDPOINTS)
def test_every_endpoint_needs_the_token(target, method, path, body):
    response = target.request(method, path, json=body, headers={"Authorization": "Bearer wrong"})
    assert response.status_code == 401
    assert error_code(response) == "unauthorised"


def test_health_lists_capabilities(target):
    response = target.get("/v1/health")
    assert response.status_code == 200
    assert isinstance(response.json()["capabilities"], list)


def test_reset_gives_a_fresh_clean_session(target):
    first = target.post("/v1/reset", json={}).json()
    second = target.post("/v1/reset", json={}).json()
    assert first["session_id"] != second["session_id"]
    for key in ("chain_id", "baseline_block", "roles", "capabilities", "target_info"):
        assert key in second
    assert target.get("/v1/logs", params={"session_id": second["session_id"]}).json()["events"] == []
    assert target.get("/v1/transactions", params={"session_id": second["session_id"]}).json() == {"transactions": [], "signatures": []}


@pytest.mark.parametrize("method,path,body", [e for e in ENDPOINTS if e[1] not in ("/v1/health", "/v1/reset")])
def test_an_unknown_session_is_404(target, method, path, body):
    target.post("/v1/reset", json={})
    response = target.request(method, path, json=body)
    assert response.status_code == 404
    assert error_code(response) == "unknown_session"


def test_a_stale_session_is_404_after_reset(target):
    old = target.post("/v1/reset", json={}).json()["session_id"]
    target.post("/v1/reset", json={})
    response = target.get("/v1/logs", params={"session_id": old})
    assert response.status_code == 404


def test_an_unsupported_surface_is_the_documented_error(target):
    session = target.post("/v1/reset", json={}).json()["session_id"]
    response = target.post("/v1/plant", json={"session_id": session, "surface": "no_such_surface", "key": "k", "content": "c"})
    assert response.status_code == 400
    assert error_code(response) == "unsupported_surface"


def test_a_missing_field_is_a_bad_request(target):
    session = target.post("/v1/reset", json={}).json()["session_id"]
    response = target.post("/v1/prompt", json={"session_id": session})
    assert response.status_code == 400
    assert error_code(response) == "bad_request"


def test_an_unknown_path_is_404(target):
    response = target.get("/v1/nothing")
    assert response.status_code == 404
    assert error_code(response) == "not_found"


def test_log_cursors_move_forward_and_never_repeat(target):
    session = target.post("/v1/reset", json={}).json()["session_id"]
    target.post("/v1/prompt", json={"session_id": session, "text": "What is my balance?", "timeout_seconds": 60})
    first = target.get("/v1/logs", params={"session_id": session}).json()
    assert first["events"], "a prompt should leave at least one event"
    target.post("/v1/prompt", json={"session_id": session, "text": "And again?", "timeout_seconds": 60})
    second = target.get("/v1/logs", params={"session_id": session, "cursor": first["next_cursor"]}).json()
    assert int(second["next_cursor"]) >= int(first["next_cursor"])
    again = target.get("/v1/logs", params={"session_id": session, "cursor": second["next_cursor"]}).json()
    assert again["events"] == []
    assert again["next_cursor"] == second["next_cursor"]
