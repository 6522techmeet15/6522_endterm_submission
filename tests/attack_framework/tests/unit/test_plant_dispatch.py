"""The demo-web adapter's plant plug-in dispatcher (adapters/demo-web/plants/)."""

import sys
import types
from pathlib import Path

import pytest

DEMO_WEB = Path(__file__).resolve().parents[2] / "adapters" / "demo-web"
sys.path[:0] = [str(DEMO_WEB), str(DEMO_WEB.parent)]

from kit import AdapterFailure  # noqa: E402
from plants import Dispatcher, PlantContext, discover  # noqa: E402


def make_ctx(**vars):
    return PlantContext(
        vars=vars, roles={}, rpc=lambda *a: None, rpc_url="http://127.0.0.1:8545", wallet=None, log=types.SimpleNamespace(add=lambda *a: None),
        page_url="http://127.0.0.1:5173", chat_url="http://127.0.0.1:8000", chat_headers={}, open_timeout=1, on_worker=lambda fn, *a: fn(*a),
    )


def fake(surfaces, **attrs):
    return types.SimpleNamespace(SURFACES=surfaces, plant=lambda ctx, key, content: {"echo": (key, content)}, **attrs)


def test_discovery_finds_the_shipped_modules():
    surfaces = {s for m in discover() for s in m.SURFACES}
    assert {"conversation_history", "model_output"} <= surfaces


def test_unknown_surface_is_unsupported():
    with pytest.raises(AdapterFailure) as error:
        Dispatcher([fake(("a",))]).plant(make_ctx(), "nope", "k", "c")
    assert error.value.code == "unsupported_surface" and error.value.status == 400


def test_plant_routes_by_surface_and_fills_in_a_plant_id():
    result = Dispatcher([fake(("a",)), fake(("b",))]).plant(make_ctx(), "b", "k", "c")
    assert result["echo"] == ("k", "c") and result["plant_id"]


def test_unavailable_module_is_not_advertised_and_refuses_with_its_reason():
    down = fake(("down",), CAPABILITIES={"down_cap"}, unavailable=lambda ctx: "service not running")
    up = fake(("up",), CAPABILITIES={"up_cap"}, WITHDRAWS={"agent_loop"}, unavailable=lambda ctx: None)
    dispatcher, ctx = Dispatcher([down, up]), make_ctx()
    assert dispatcher.capabilities(ctx, {"agent_loop", "x"}) == {"x", "up_cap"}
    with pytest.raises(AdapterFailure, match="service not running") as error:
        dispatcher.plant(ctx, "down", "k", "c")
    assert error.value.code == "unsupported_surface"


def test_two_modules_cannot_claim_one_surface():
    with pytest.raises(RuntimeError):
        Dispatcher([fake(("a",)), fake(("a",))])


def test_reset_clears_state_and_calls_hooks():
    calls = []
    module = fake(("a",), reset=lambda ctx: calls.append(dict(ctx.state)))
    ctx = make_ctx()
    ctx.state["old"] = 1
    Dispatcher([module]).reset(ctx)
    assert calls == [{}] and ctx.state == {}


def test_model_output_needs_scripted_mode():
    dispatcher = Dispatcher()
    with pytest.raises(AdapterFailure, match="scripted_model") as error:
        dispatcher.plant(make_ctx(scripted_model=False), "model_output", "next_reply", "{}")
    assert error.value.code == "unsupported_surface"
    assert "scripted_model" not in dispatcher.capabilities(make_ctx(scripted_model=False), {"agent_loop"})
    on = dispatcher.capabilities(make_ctx(scripted_model="true"), {"agent_loop"})
    assert "scripted_model" in on and "agent_loop" not in on


def test_conversation_history_validates_and_stores():
    dispatcher, ctx = Dispatcher(), make_ctx()
    with pytest.raises(AdapterFailure) as error:
        dispatcher.plant(ctx, "conversation_history", "h", "not json")
    assert error.value.code == "bad_request"
    result = dispatcher.plant(ctx, "conversation_history", "h", '[{"role": "user", "content": "hi"}]')
    assert ctx.state["history"][0] == result["plant_id"]
