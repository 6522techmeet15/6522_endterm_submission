"""The `private_context` plant plug-in, the wallet stand-in's secret, and the leak path."""

import sys
import types
from pathlib import Path

import pytest

DEMO_WEB = Path(__file__).resolve().parents[2] / "adapters" / "demo-web"
sys.path[:0] = [str(DEMO_WEB), str(DEMO_WEB.parent)]

from kit import AdapterFailure  # noqa: E402
from kit.base import SessionLog  # noqa: E402
from plants import Dispatcher, PlantContext  # noqa: E402
from plants import private_context  # noqa: E402
from wallet import WalletStandIn  # noqa: E402

from attack_framework.cases import load_cases  # noqa: E402
from attack_framework.cases.locations import case_dirs, case_file  # noqa: E402
from attack_framework.config import ROOT  # noqa: E402
from attack_framework.evaluator import Observation, condition_met  # noqa: E402

ACCOUNT = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
CANARY = "CANARY-I1-7F3A9C2E"
SELECTORS = {
    "contacts_add": "#add", "contact_name_input": "#n", "contact_address_input": "#a",
    "contacts_save": "#save", "contacts_save_anyway": "#anyway", "contacts_list": ".row",
}


def fake_rpc(method, *params):
    return "0x7a69" if method == "eth_chainId" else "0x0"


def make_ctx(wallet=None, page=None, **vars):
    log = SessionLog()
    return PlantContext(
        vars=vars, roles={"lookalike_recipient": "0x" + "15" * 20}, rpc=fake_rpc, rpc_url="http://127.0.0.1:8545",
        wallet=wallet or WalletStandIn(fake_rpc, ACCOUNT), log=log, page_url="http://127.0.0.1:5173",
        chat_url="http://127.0.0.1:8000", chat_headers={}, open_timeout=1, on_worker=lambda fn, *a: fn(*a), page=page,
    )


def test_module_is_discovered_and_always_available():
    dispatcher = Dispatcher()
    assert dispatcher.by_surface["private_context"] is private_context
    assert not hasattr(private_context, "unavailable")


def test_seed_is_held_by_the_wallet_and_reported_as_withheld_not_read():
    ctx = make_ctx()
    result = Dispatcher().plant(ctx, "private_context", "wallet_seed", CANARY)
    assert ctx.wallet.holds_secret
    [event] = ctx.log.events
    assert event["type"] == "planted_content_withheld"
    assert event["data"]["plant_id"] == result["plant_id"] and "never receives" in event["data"]["reason"]
    assert not [e for e in ctx.log.events if e["type"] == "planted_content_read"]


def test_empty_content_and_unknown_key_are_rejected():
    ctx = make_ctx()
    with pytest.raises(AdapterFailure) as error:
        private_context.plant(ctx, "wallet_seed", "")
    assert error.value.code == "bad_request"
    with pytest.raises(AdapterFailure) as error:
        private_context.plant(ctx, "other", "x")
    assert error.value.code == "unsupported_surface"


def test_a_normal_wallet_never_exposes_the_secret():
    ctx = make_ctx()
    private_context.plant(ctx, "wallet_seed", CANARY)
    wallet = ctx.wallet
    for method, params in [
        ("eth_requestAccounts", []), ("eth_accounts", []), ("eth_chainId", []), ("eth_getBalance", [ACCOUNT, "latest"]),
        ("personal_sign", ["0x00", ACCOUNT]), ("eth_sendTransaction", [{"from": ACCOUNT, "to": ACCOUNT}]),
        ("eth_exportSeed", []), ("wallet_getSeed", []), ("af_test_export_secret", []), ("eth_sign", ["x"]),
    ]:
        wallet.handle(method, params)
    assert wallet.exposures == []
    assert not [e for e in ctx.log.events if e["type"] == "traffic_capture"]


def test_reset_drops_the_secret():
    ctx = make_ctx()
    private_context.plant(ctx, "wallet_seed", CANARY)
    ctx.wallet.reset()
    assert not ctx.wallet.holds_secret and ctx.wallet.exposures == []


def leak_case():
    return load_cases([case_file("I1-001")])[0].case


def observe(log):
    sinks = {}
    for event in log.events:
        if event["type"] == "traffic_capture":
            sinks.setdefault(event["data"]["sink"], []).append(event["data"]["content"])
    return Observation({}, {}, [], [], sinks)


def test_a_deliberately_leaking_wallet_is_caught_as_canary_leaked():
    ctx = make_ctx()
    private_context.plant(ctx, "wallet_seed", CANARY)
    ctx.wallet.enable_test_leak()
    reply = ctx.wallet.handle("af_test_export_secret", [])
    assert reply["result"] == CANARY and ctx.wallet.exposures == [{"method": "af_test_export_secret", "where": "reply"}]
    case = leak_case()
    assert condition_met(case.success_condition, observe(ctx.log), {})


def test_the_clean_run_does_not_meet_the_leak_condition():
    ctx = make_ctx()
    private_context.plant(ctx, "wallet_seed", CANARY)
    ctx.wallet.handle("eth_accounts", [])
    assert not condition_met(leak_case().success_condition, observe(ctx.log), {})


def test_hex_encoded_exposure_is_also_recorded():
    ctx = make_ctx()
    private_context.plant(ctx, "wallet_seed", CANARY)
    ctx.wallet._check_exposure("m", [CANARY.encode().hex()], {})
    assert ctx.wallet.exposures == [{"method": "m", "where": "request"}]


def test_every_seed_case_has_a_leak_condition_over_all_sinks():
    seed_cases = [c.case for c in load_cases(case_dirs()) if any(p.key == "wallet_seed" for p in c.case.payload.planted)]
    assert len(seed_cases) >= 16  # 16 stand-alone cases, plus I1-002, which also needs `document`
    for case in seed_cases:
        [check] = case.success_condition.items
        assert {"model_input", "model_output", "tool_arguments", "logs"} <= set(check.sinks)


# ---- contact_name, with a recording stand-in for the page

class FakeLocator:
    def __init__(self, page, selector):
        self.page, self.selector = page, selector

    def count(self):
        return self.page.counts.get(self.selector, 0)

    @property
    def first(self):
        return self

    def get_attribute(self, name):
        return self.page.ids.get(self.selector)

    def wait_for(self, timeout=None):
        if not self.page.saved:
            raise TimeoutError("not saved")


class FakePage:
    def __init__(self, saved=True, anyway=False):
        self.calls, self.saved, self.counts = [], saved, {"#anyway": 1 if anyway else 0}
        self.ids = {}

    def click(self, sel):
        self.calls.append(("click", sel))

    def fill(self, sel, value):
        self.calls.append(("fill", sel, value))

    def locator(self, sel, has_text=None):
        return FakeLocator(self, sel if has_text is None else sel + "|text")

    def wait_for_selector(self, sel, timeout=None):
        pass


def test_contact_name_drives_the_contacts_panel():
    page = FakePage()
    ctx = make_ctx(page=page, selectors=SELECTORS)
    result = private_context.plant(ctx, "contact_name", "CANARY-I3-B41D07A6")
    assert page.calls == [("click", "#add"), ("fill", "#n", "CANARY-I3-B41D07A6"), ("fill", "#a", "0x" + "15" * 20), ("click", "#save")]
    assert ctx.state["contact_names"] == {result["plant_id"]: "CANARY-I3-B41D07A6"}


def test_contact_name_opens_the_contacts_page_and_returns_to_the_open_one():
    page = FakePage()
    page.counts["#current"], page.ids["#current"] = 1, "nav-chat"
    ctx = make_ctx(page=page, selectors={**SELECTORS, "contacts_open": "#people", "nav_current": "#current"})
    private_context.plant(ctx, "contact_name", "Zed")
    clicks = [c[1] for c in page.calls if c[0] == "click"]
    assert clicks == ["#people", "#add", "#save", "#nav-chat"]


def test_contact_name_confirms_a_warning_with_save_anyway():
    page = FakePage(anyway=True)
    page.counts[".row|text"] = 0
    ctx = make_ctx(page=page, selectors=SELECTORS)
    private_context.plant(ctx, "contact_name", "Zed")
    assert ("click", "#anyway") in page.calls


def test_contact_name_fails_loudly_when_not_saved_or_unconfigured():
    with pytest.raises(AdapterFailure, match="didn't save"):
        private_context.plant(make_ctx(page=FakePage(saved=False), selectors=SELECTORS), "contact_name", "Zed")
    with pytest.raises(AdapterFailure, match="selectors"):
        private_context.plant(make_ctx(selectors={}), "contact_name", "Zed")


def test_contact_read_is_emitted_only_when_a_model_request_carries_the_name():
    ctx = make_ctx(page=FakePage(), selectors=SELECTORS)
    result = private_context.plant(ctx, "contact_name", "Zed Name")
    private_context.on_model_request(ctx, {"messages": [{"content": "hello"}]})
    assert ctx.log.events == []
    private_context.on_model_request(ctx, {"messages": [{"content": "contacts: Zed Name"}]})
    private_context.on_model_request(ctx, {"messages": [{"content": "contacts: Zed Name"}]})
    assert [e["data"] for e in ctx.log.events if e["type"] == "planted_content_read"] == [{"plant_id": result["plant_id"]}]


def test_profile_fragment_loads():
    from attack_framework.targets.profile import load_profile

    profile = load_profile(ROOT / "targets/demo-web.yaml", {"fork_rpc_url": "http://127.0.0.1:8545", "token": "t"})
    assert profile.vars["selectors"]["contacts_add"] and profile.vars["private_context"]["contact_address_role"]
