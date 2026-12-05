"""zkAPI with one client per kind of call (#298): routing and the intent judge can each have their own client."""

import json

import intent_judge
import model_picker
import pytest
from agent_core.agent import Agent
from agent_core.messages import Message
from agent_core.providers import zkapi
from agent_core.providers.base import (
    GenerateParams,
    ModelResponse,
    Provider,
    ProviderInfo,
)
from agent_core.providers.config import (
    FallbackSpec,
    HttpSpec,
    LaneSpec,
    ModelChoice,
    spec_for,
    zkapi_clients,
)
from agent_core.providers.factory import build
from agent_core.providers.http_model import HttpModelProvider
from agent_core.providers.lanes import LaneProvider
from sub_agents.wallet_assistant.agent import CONFIG

from tests.agent.fakes import ScriptedProvider, text

CHAT, ROUTE, JUDGE = "http://127.0.0.1:8797/v1", "http://127.0.0.1:8798/v1", "http://127.0.0.1:8799/v1"


@pytest.fixture
def zkapi_env(monkeypatch: pytest.MonkeyPatch) -> pytest.MonkeyPatch:
    monkeypatch.setenv("LLM_PROVIDER", "zkapi")
    monkeypatch.setenv("LLM_MODEL", "anthropic/claude-haiku-4.5")
    monkeypatch.setenv("ZKAPI_BASE_URL", CHAT)
    monkeypatch.setenv("ZKAPI_FALLBACK", "none")
    monkeypatch.setenv("LOCAL_MODEL_BASE_URL", "http://127.0.0.1:11434")
    monkeypatch.setenv("LOCAL_MODEL_NAME", "qwen3:4b-instruct")
    monkeypatch.setenv("LOCAL_MODEL_API", "ollama")
    monkeypatch.delenv("ZKAPI_ROUTE_BASE_URL", raising=False)
    monkeypatch.delenv("ZKAPI_JUDGE_BASE_URL", raising=False)
    return monkeypatch


def test_one_client_by_default(zkapi_env: pytest.MonkeyPatch) -> None:
    spec = spec_for(ModelChoice())
    assert isinstance(spec, HttpSpec) and spec.base_url == "http://127.0.0.1:8797"


def test_routing_and_the_judge_get_their_own_clients(zkapi_env: pytest.MonkeyPatch) -> None:
    zkapi_env.setenv("ZKAPI_ROUTE_BASE_URL", ROUTE)
    zkapi_env.setenv("ZKAPI_JUDGE_BASE_URL", JUDGE)
    spec = spec_for(ModelChoice())
    assert isinstance(spec, LaneSpec)
    lanes = dict(spec.lanes)
    assert {lane: s.base_url for lane, s in lanes.items()} == {
        "chat": "http://127.0.0.1:8797", "route": "http://127.0.0.1:8798", "judge": "http://127.0.0.1:8799"
    }
    assert all(s.gateway == "openrouter" and s.model == "anthropic/claude-haiku-4.5" for s in lanes.values())
    provider, runtime = build(spec)
    assert runtime is None and isinstance(provider, LaneProvider)
    assert all(isinstance(p, HttpModelProvider) for p in provider.lanes.values())
    assert provider.info().data_leaves_machine  # the client's 127.0.0.1 never counts as local


def test_a_lane_set_to_the_chat_clients_address_is_no_lane(zkapi_env: pytest.MonkeyPatch) -> None:
    zkapi_env.setenv("ZKAPI_ROUTE_BASE_URL", "http://localhost:8797/")
    zkapi_env.setenv("ZKAPI_JUDGE_BASE_URL", JUDGE)
    spec = spec_for(ModelChoice())
    assert isinstance(spec, LaneSpec) and [lane for lane, _ in spec.lanes] == ["chat", "judge"]


def test_the_local_stand_in_covers_every_lane(zkapi_env: pytest.MonkeyPatch) -> None:
    zkapi_env.setenv("ZKAPI_FALLBACK", "local")
    zkapi_env.setenv("ZKAPI_JUDGE_BASE_URL", JUDGE)
    spec = spec_for(ModelChoice())
    assert isinstance(spec, FallbackSpec) and isinstance(spec.main, LaneSpec)


def test_the_local_model_may_not_share_a_lanes_address(zkapi_env: pytest.MonkeyPatch) -> None:
    # A local model at a zkAPI client's address would count as local while its data goes to OpenRouter.
    zkapi_env.setenv("LLM_PROVIDER", "ollama")
    zkapi_env.setenv("ZKAPI_JUDGE_BASE_URL", "http://127.0.0.1:11434/v1")
    with pytest.raises(ValueError, match="judge_base_url"):
        spec_for(ModelChoice())


class Recorder(Provider):
    def __init__(self, name: str, leaves: bool = True) -> None:
        self.name, self.leaves, self.calls = name, leaves, 0

    def info(self) -> ProviderInfo:
        return ProviderInfo(runs_locally=False, data_leaves_machine=self.leaves)

    async def generate(self, messages, tools, params=None) -> ModelResponse:
        self.calls += 1
        return text(self.name)


async def test_each_call_goes_to_its_lanes_client() -> None:
    chat, route, judge = Recorder("chat"), Recorder("route"), Recorder("judge")
    lanes = LaneProvider({"chat": chat, "route": route, "judge": judge})
    for lane in ("route", "judge", "chat"):
        assert (await lanes.generate([], [], GenerateParams(lane=lane))).text == lane
    assert (await lanes.generate([], [], None)).text == "chat"
    assert (chat.calls, route.calls, judge.calls) == (2, 1, 1)


async def test_a_lane_without_a_client_uses_the_chats() -> None:
    lanes = LaneProvider({"chat": Recorder("chat"), "judge": Recorder("judge")})
    assert (await lanes.generate([], [], GenerateParams(lane="route"))).text == "chat"


def test_every_lane_must_go_where_the_chat_goes() -> None:
    with pytest.raises(ValueError, match="judge lane"):
        LaneProvider({"chat": Recorder("chat"), "judge": Recorder("judge", leaves=False)})
    with pytest.raises(ValueError, match="chat lane"):
        LaneProvider({"judge": Recorder("judge")})


async def test_the_agents_routing_call_is_on_the_route_lane_and_its_answer_on_the_chats() -> None:
    provider = ScriptedProvider([text("You have 1 ETH.")], route=["wallet"])
    await Agent(CONFIG, provider).step([Message.user("what's my balance?")])
    assert [p.lane for _, p in provider.route_requests] == ["route"]
    assert [p.lane for _, _, p in provider.requests] == ["chat"]


@pytest.mark.parametrize("many", [False, True])
async def test_the_intent_judge_is_on_the_judge_lane(many: bool) -> None:
    seen: list[GenerateParams] = []

    class Judge(Recorder):
        async def generate(self, messages, tools, params=None) -> ModelResponse:
            seen.append(params)
            verdict = {"asked_in_message": 1, "request_type": "request", "still_wanted": True, "values_match": True, "verdict": "yes"}
            return text(json.dumps({"payments": [verdict, verdict]} if many else verdict))

    proposal = {"recipient": "Rahul", "amount": "0.05 ETH"}
    if many:
        await intent_judge.ask_many(Judge("judge"), ["pay rahul and priya"], [proposal, {"recipient": "Priya", "amount": "0.1 ETH"}], None)
    else:
        await intent_judge.ask(Judge("judge"), ["pay rahul 0.05 eth"], proposal, None)
    assert [p.lane for p in seen] == ["judge"]


def fake_checks(env: pytest.MonkeyPatch, statuses: dict[str, str]) -> list[str]:
    """check_client answering `statuses` by URL ("ok" for any other), recording what was asked."""
    asked: list[str] = []

    def check(url: str) -> zkapi.ClientCheck:
        asked.append(url)
        return zkapi.ClientCheck(statuses.get(url, "ok"))

    env.setattr(zkapi, "check_client", check)
    env.setattr(zkapi, "_last", None)
    return asked


def test_health_asks_every_client_and_names_the_one_that_does_not_answer(zkapi_env: pytest.MonkeyPatch) -> None:
    zkapi_env.setenv("ZKAPI_JUDGE_BASE_URL", JUDGE)
    asked = fake_checks(zkapi_env, {JUDGE: "unreachable"})
    status = zkapi.client_status()
    assert sorted(asked) == [CHAT, JUDGE]
    assert status == {"client": "unreachable", "fallback": "none", "lane": "judge", "clients": {"chat": "ok", "judge": "unreachable"}}


def test_health_puts_a_client_that_does_not_answer_before_a_private_connection_that_is_down(zkapi_env: pytest.MonkeyPatch) -> None:
    # The page stays quiet about "private_connection": it must not hide a judge client that is down.
    zkapi_env.setenv("ZKAPI_JUDGE_BASE_URL", JUDGE)
    fake_checks(zkapi_env, {CHAT: "private_connection", JUDGE: "unreachable"})
    status = zkapi.client_status()
    assert status is not None and (status["client"], status["lane"]) == ("unreachable", "judge")


def test_health_sends_addresses_only_in_debug_mode_and_without_credentials(zkapi_env: pytest.MonkeyPatch) -> None:
    zkapi_env.setenv("ZKAPI_JUDGE_BASE_URL", "http://user:secret@127.0.0.1:8799/v1?key=abc")
    fake_checks(zkapi_env, {})
    zkapi_env.setenv("ETHPS_DEBUG", "0")
    assert "urls" not in (zkapi.client_status() or {})
    zkapi_env.setenv("ETHPS_DEBUG", "1")
    zkapi_env.setattr(zkapi, "_last", None)
    urls = (zkapi.client_status() or {})["urls"]
    assert "secret" not in json.dumps(urls) and "abc" not in json.dumps(urls)


def test_health_counts_a_slow_round_from_when_it_finished(zkapi_env: pytest.MonkeyPatch) -> None:
    clock = iter([100.0, 100.0, 107.0, 108.0])  # checks took 7 s: still fresh a second later
    zkapi_env.setattr(zkapi.time, "monotonic", lambda: next(clock))
    asked = fake_checks(zkapi_env, {})
    zkapi.client_status()
    zkapi.client_status()
    assert len(asked) == 1


@pytest.mark.parametrize(
    ("chat", "other", "clients"),
    [
        ("http://127.0.0.1:8797/v1", "http://localhost:8797", ["chat"]),  # one client, written two ways
        ("http://127.0.0.1:8797/v1/", "http://[::1]:8797/v1", ["chat"]),
        ("https://gw.example/chat/v1", "https://gw.example/judge/v1", ["chat", "judge"]),  # a gateway that routes by path
        ("http://127.0.0.1:8797/v1", "http://127.0.0.1:8799/v1", ["chat", "judge"]),
    ],
)
def test_one_comparison_of_client_addresses_everywhere(zkapi_env: pytest.MonkeyPatch, chat: str, other: str, clients: list[str]) -> None:
    zkapi_env.setenv("ZKAPI_BASE_URL", chat)
    zkapi_env.setenv("ZKAPI_JUDGE_BASE_URL", other)
    assert list(zkapi_clients()) == clients
    asked = fake_checks(zkapi_env, {})
    zkapi.client_status()
    assert all(url.endswith("/v1") and "/v1/v1" not in url for url in asked)  # each client's API, never {base}/models


@pytest.mark.parametrize(("chat", "other"), [(CHAT, "http://203.0.113.5:8799/v1"), ("http://203.0.113.5:8797/v1", JUDGE)])
def test_a_client_elsewhere_is_refused_when_base_urls_is_on_this_computer_and_the_other_way_round(zkapi_env: pytest.MonkeyPatch, chat: str, other: str) -> None:
    # /health's route note and LLM_PROXY_URL follow base_url: a mixed setup would understate where the judge's calls go from.
    zkapi_env.setenv("ZKAPI_BASE_URL", chat)
    zkapi_env.setenv("ZKAPI_JUDGE_BASE_URL", other)
    with pytest.raises(ValueError, match="judge_base_url must name a zkAPI client"):
        spec_for(ModelChoice())


def test_errors_name_which_client_failed(zkapi_env: pytest.MonkeyPatch) -> None:
    zkapi_env.setenv("ZKAPI_ROUTE_BASE_URL", ROUTE)
    zkapi_env.setenv("ZKAPI_JUDGE_BASE_URL", JUDGE)
    spec = spec_for(ModelChoice())
    assert isinstance(spec, LaneSpec)
    assert {lane: s.name for lane, s in spec.lanes} == {
        "chat": "the zkAPI client", "route": "the zkAPI client for routing", "judge": "the zkAPI client for the intent judge"
    }


def test_picking_a_zkapi_model_checks_every_client_and_names_the_one_that_does_not_answer(zkapi_env: pytest.MonkeyPatch) -> None:
    zkapi_env.setenv("ZKAPI_ROUTE_BASE_URL", ROUTE)
    asked = fake_checks(zkapi_env, {ROUTE: "unreachable"})
    zkapi_env.setattr(model_picker, "check_clients", zkapi.check_clients)
    with pytest.raises(model_picker.PickError, match=r"for routing \(model\.zkapi\.route_base_url\) is not answering"):
        model_picker.warm(Recorder("chat"), None)
    assert sorted(asked) == [CHAT, ROUTE]


def test_the_debug_network_view_shows_the_chats_own_client(zkapi_env: pytest.MonkeyPatch) -> None:
    import server

    zkapi_env.setenv("ZKAPI_JUDGE_BASE_URL", JUDGE)
    provider, _ = build(spec_for(ModelChoice()))
    zkapi_env.setattr(server, "chat_agent", lambda *a, **k: type("A", (), {"provider": provider})())
    shown = server._network_model()
    assert (shown["provider"], shown["model"]) == ("HttpModelProvider", "anthropic/claude-haiku-4.5")
    assert shown["base_url"].startswith("http://127.0.0.1:8797")


@pytest.mark.parametrize("judge_lane", [False, True])
def test_health_and_the_network_view_see_the_model_behind_the_secret_gate(zkapi_env: pytest.MonkeyPatch, judge_lane: bool) -> None:
    # The pool hands out SecretGate (AU-002), which has no model, main or _client of its own: /health showed "model":
    # null and the network view "SecretGate" with no address (review of #417).
    import server
    from agent_core.providers.factory import ProviderPool
    from llm_guardrails.secret_gate import SecretGate

    if judge_lane:
        zkapi_env.setenv("ZKAPI_JUDGE_BASE_URL", JUDGE)
    provider = ProviderPool(lambda choice: build(spec_for(choice))).get(ModelChoice())
    assert isinstance(provider, SecretGate)
    zkapi_env.setattr(server, "chat_agent", lambda *a, **k: type("A", (), {"provider": provider})())
    shown = server._network_model()
    assert (shown["provider"], shown["model"]) == ("HttpModelProvider", "anthropic/claude-haiku-4.5")
    assert shown["base_url"].startswith("http://127.0.0.1:8797")
    if not judge_lane:  # a LaneProvider has no model attribute of its own, gate or not
        assert server._model_info()["model"] == "anthropic/claude-haiku-4.5"
