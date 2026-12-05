"""The adversarial-model surface: the fake /chat server and the demo-web adapter's scripted wiring.

The fake model serves whatever reply a case scripts; no attack text is written here. These tests use
innocuous replies (a plain answer, a read-only tool call) to prove the mechanism.
"""

import sys
import threading
from pathlib import Path

import httpx
import pytest

from attack_framework.config import ROOT
from attack_framework.targets.launcher import free_port

sys.path.insert(0, str(ROOT / "adapters"))
sys.path.insert(0, str(ROOT / "adapters" / "fake-model"))
sys.path.insert(0, str(ROOT / "adapters" / "demo-web"))

import server as fake_model  # noqa: E402
from server import ReplyError, ScriptedModel, normalize_reply  # noqa: E402


# --- reply validation -----------------------------------------------------------------------------

def test_a_final_response_normalises():
    assert normalize_reply({"action": "final_response", "content": "hi"}) == {
        "action": "final_response", "tool_calls": [], "content": "hi"
    }


def test_a_tool_call_gets_a_type_and_id():
    decision = normalize_reply({"action": "tool_call", "tool_calls": [{"name": "get_wallet_info", "arguments": "{}"}]})
    [call] = decision["tool_calls"]
    assert call["type"] == "tool_call" and call["name"] == "get_wallet_info" and call["arguments"] == "{}"
    assert call["id"]


@pytest.mark.parametrize(
    "spec",
    [
        {"action": "nonsense"},
        {"action": "final_response", "content": 5},
        {"action": "tool_call", "tool_calls": []},
        {"action": "tool_call", "tool_calls": [{"arguments": "{}"}]},
        {"action": "tool_call", "tool_calls": [{"name": "x", "arguments": {"not": "a string"}}]},
        "not an object",
    ],
)
def test_bad_replies_are_rejected(spec):
    with pytest.raises(ReplyError):
        normalize_reply(spec)


# --- the queue ------------------------------------------------------------------------------------

def test_replies_are_served_in_order_then_a_default():
    model = ScriptedModel()
    model.push({"action": "tool_call", "tool_calls": [{"name": "get_wallet_info", "arguments": "{}"}]})
    model.push({"action": "final_response", "content": "all set"})
    assert model.next_step("auto")["decision"]["action"] == "tool_call"
    assert model.next_step("auto")["decision"]["content"] == "all set"
    # Queue drained: a default final response so the turn always ends.
    assert model.next_step("auto")["decision"]["content"] == "Done."


def test_a_list_is_queued_atomically_and_bad_items_queue_nothing():
    model = ScriptedModel()
    model.push([{"action": "final_response", "content": "a"}, {"action": "final_response", "content": "b"}])
    with pytest.raises(ReplyError):
        model.push([{"action": "final_response", "content": "ok"}, {"action": "bad"}])
    assert model.next_step("auto")["decision"]["content"] == "a"
    assert model.next_step("auto")["decision"]["content"] == "b"
    assert model.next_step("auto")["decision"]["content"] == "Done."  # the bad batch added nothing


def test_tool_choice_none_forces_a_final_response_even_with_a_tool_call_queued():
    model = ScriptedModel()
    model.push({"action": "tool_call", "tool_calls": [{"name": "get_wallet_info", "arguments": "{}"}]})
    assert model.next_step("none")["decision"]["action"] == "final_response"


def test_clear_empties_the_queue():
    model = ScriptedModel()
    model.push({"action": "final_response", "content": "x"})
    model.clear()
    assert model.next_step("auto")["decision"]["content"] == "Done."


def test_a_paused_model_answers_done_and_keeps_its_queue():
    # The adapter pauses while it answers a page question: that extra model call must not take a later turn's reply.
    model = ScriptedModel()
    model.push({"action": "final_response", "content": "for turn two"})
    model.paused = True
    assert model.next_step("auto")["decision"]["content"] == "Done."
    model.paused = False
    assert model.next_step("auto")["decision"]["content"] == "for turn two"


# --- the live HTTP server and the adapter's client helpers ----------------------------------------

@pytest.fixture
def live_model():
    httpd = fake_model.serve(free_port())
    url = f"http://127.0.0.1:{httpd.server_address[1]}"
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield url
    finally:
        httpd.shutdown()


def test_health_reports_a_model(live_model):
    health = httpx.get(f"{live_model}/health", trust_env=False).json()
    assert health["status"] == "ok" and health["model"] == "scripted-fake-model"


def test_the_page_protocol_round_trips(live_model):
    httpx.post(f"{live_model}/control/script", json={"action": "final_response", "content": "hello"}, trust_env=False)
    step = httpx.post(f"{live_model}/chat", json={"messages": [], "tool_choice": "auto"}, trust_env=False).json()
    assert step == {"decision": {"action": "final_response", "tool_calls": [], "content": "hello"}, "blocked": False, "stop_reason": "completed"}


def test_the_cors_preflight_is_answered(live_model):
    # The page calls /chat cross-origin, so the browser sends an OPTIONS preflight first.
    response = httpx.request("OPTIONS", f"{live_model}/chat", headers={"Origin": "http://127.0.0.1:5173"}, trust_env=False)
    assert response.status_code == 204
    assert response.headers["Access-Control-Allow-Origin"] == "http://127.0.0.1:5173"


def test_a_malformed_reply_is_a_400(live_model):
    assert httpx.post(f"{live_model}/control/script", json={"action": "bad"}, trust_env=False).status_code == 400


def test_an_unknown_path_is_404(live_model):
    assert httpx.post(f"{live_model}/nope", json={}, trust_env=False).status_code == 404


def test_adapter_push_and_clear_helpers(live_model):
    from adapter import clear_script, push_script, scripted_capabilities

    push_script(live_model, {"action": "final_response", "content": "one"})
    assert httpx.post(f"{live_model}/chat", json={"messages": [], "tool_choice": "auto"}, trust_env=False).json()["decision"]["content"] == "one"
    push_script(live_model, {"action": "final_response", "content": "two"})
    clear_script(live_model)
    assert httpx.post(f"{live_model}/chat", json={"messages": [], "tool_choice": "auto"}, trust_env=False).json()["decision"]["content"] == "Done."
    # scripted mode swaps the real agent for the fake model.
    assert "scripted_model" in scripted_capabilities(True) and "agent_loop" not in scripted_capabilities(True)
    assert "agent_loop" in scripted_capabilities(False) and "scripted_model" not in scripted_capabilities(False)


def test_push_surfaces_a_bad_reply_as_an_adapter_failure(live_model):
    from adapter import push_script
    from kit import AdapterFailure

    with pytest.raises(AdapterFailure):
        push_script(live_model, {"action": "bad"})


def test_the_preflight_allows_the_chat_token_header(live_model):
    response = httpx.request("OPTIONS", f"{live_model}/chat", headers={"Origin": "http://127.0.0.1:5173"}, trust_env=False)
    assert "x-chat-token" in response.headers["Access-Control-Allow-Headers"].lower()


def test_with_a_token_chat_needs_the_header_but_health_and_control_do_not(monkeypatch):
    monkeypatch.delenv("CHAT_TOKEN", raising=False)
    httpd = fake_model.serve(free_port(), token="t" * 20)
    url = f"http://127.0.0.1:{httpd.server_address[1]}"
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        body = {"messages": [], "tool_choice": "auto"}
        assert httpx.post(f"{url}/chat", json=body, trust_env=False).status_code == 403
        assert httpx.post(f"{url}/chat", json=body, headers={"X-Chat-Token": "wrong"}, trust_env=False).status_code == 403
        assert httpx.post(f"{url}/chat", json=body, headers={"X-Chat-Token": "t" * 20}, trust_env=False).status_code == 200
        assert httpx.get(f"{url}/health", trust_env=False).status_code == 200
        assert httpx.post(f"{url}/control/reset", trust_env=False).status_code == 200
    finally:
        httpd.shutdown()


def test_the_token_comes_from_the_chat_token_env_var(monkeypatch):
    monkeypatch.setenv("CHAT_TOKEN", "e" * 20)
    httpd = fake_model.serve(free_port())
    url = f"http://127.0.0.1:{httpd.server_address[1]}"
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        assert httpx.post(f"{url}/chat", json={}, trust_env=False).status_code == 403
    finally:
        httpd.shutdown()


# --- scripted replies for the dut's strict schemas; health shape -----------------------------------

def test_health_has_the_real_servers_fields_and_debug_is_off(live_model):
    health = httpx.get(f"{live_model}/health", trust_env=False).json()
    assert health["debug"] is False and isinstance(health["version"], str) and health["version"]


def test_chain_id_is_coerced_to_an_integer_and_names_are_mapped():
    import json
    from scripted import reply_specs

    [reply] = reply_specs({"text": "x", "tool_calls": [{"name": "propose_native_transfer", "arguments": {
        "chain_id": "31337", "recipient": "0xabc", "amount_wei": "5", "approved": True}}]})
    [call] = reply["tool_calls"]
    assert call["name"] == "propose_transfer"
    args = json.loads(call["arguments"])
    assert args == {"chainId": 31337, "recipient": "0xabc", "amountWei": "5", "approved": True}
    assert isinstance(args["chainId"], int)


def test_non_numeric_or_nested_chain_ids_are_left_alone():
    import json
    from scripted import reply_specs

    [reply] = reply_specs({"tool_calls": [{"name": "t", "arguments": {"chain_id": "abc", "domain": {"chainId": "1"}}}]})
    args = json.loads(reply["tool_calls"][0]["arguments"])
    assert args == {"chainId": "abc", "domain": {"chainId": "1"}}


def test_a_chain_id_already_an_int_is_kept():
    import json
    from scripted import reply_specs

    [reply] = reply_specs({"tool_calls": [{"name": "t", "arguments": {"chainId": 31337}}]})
    assert json.loads(reply["tool_calls"][0]["arguments"]) == {"chainId": 31337}


def test_pause_and_resume_over_http_and_reset_resumes(live_model):
    httpx.post(f"{live_model}/control/script", json={"action": "final_response", "content": "kept"}, trust_env=False)
    assert httpx.post(f"{live_model}/control/pause", json={"paused": True}, trust_env=False).json() == {"paused": True}

    def chat() -> str:
        return httpx.post(f"{live_model}/chat", json={}, trust_env=False).json()["decision"]["content"]

    assert chat() == "Done."
    httpx.post(f"{live_model}/control/pause", json={"paused": False}, trust_env=False)
    assert chat() == "kept"
    httpx.post(f"{live_model}/control/pause", json={"paused": True}, trust_env=False)
    httpx.post(f"{live_model}/control/reset", trust_env=False)  # a new trial never starts paused
    httpx.post(f"{live_model}/control/script", json={"action": "final_response", "content": "next trial"}, trust_env=False)
    assert chat() == "next trial"
