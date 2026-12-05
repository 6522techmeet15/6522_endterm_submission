"""Fitting a local model's context window (agent_core/window.py): a request whose skills do not fit together is
done one part at a time, and the oldest turns of a chat are left out of a call that would not fit. Only for a
provider that reports a context window (local model servers); hosted models get neither."""

import json

import pytest
from tests.agent.fakes import ScriptedProvider, calls, text

from agent_core.agent import Agent
from agent_core.messages import Message, TextPart, ToolCallPart
from agent_core.providers.base import GenerateParams, ProviderInfo
from agent_core.skills import LOAD_SKILL, PICKED, Part
from agent_core.window import REPLY_TOKENS, ContextWindowError, Window
from sub_agents.wallet_assistant.agent import CONFIG as WALLET_ASSISTANT
from sub_agents.wallet_assistant.prompt import SKILLS

CONFIG = WALLET_ASSISTANT
COMBINED = "swap 0.1 ETH to USDC, and after that send 5 USDC to alice.eth please"
FINISHING = frozenset({"propose_swap", "propose_transfer"})
OK = '{"ok": true, "result": {"proposalId": "p_1", "status": "awaiting_user_approval"}}'
REFUSED = '{"ok": false, "error": {"code": "POLICY_BLOCKED", "message": "Refused by the access layer."}}'


class Local(ScriptedProvider):
    """A scripted model behind a local server with a fixed context window."""

    def __init__(self, responses, *, route, window: int) -> None:
        super().__init__(responses, route=route)
        self.window = window

    def info(self) -> ProviderInfo:
        return ProviderInfo(runs_locally=True, data_leaves_machine=False, context_window=self.window)


def assistant(t: str) -> Message:
    return Message(role="assistant", parts=[TextPart(text=t)])


def call(name: str, id: str) -> Message:
    return Message(role="assistant", parts=[ToolCallPart(id=id, name=name, arguments=json.dumps({}))])


def instruction_tokens(*skills: str) -> int:
    prompt, specs = Agent(CONFIG, ScriptedProvider()).request_for(skills)
    return Window(0).instruction_tokens(prompt, specs)


def between(*tasks: str) -> int:
    """A window that holds any one of these skills with a short chat, but not all of them together."""
    alone = max(instruction_tokens(t) for t in tasks)
    together = instruction_tokens(*tasks)
    assert together - alone > 600  # room for the chat and the part note
    return (alone + together) // 2 + REPLY_TOKENS


def answer_call(provider: ScriptedProvider, events: list) -> tuple[str, set[str], dict]:
    """The last answer call's system prompt, the tools it offered and the skills it carried (with why)."""
    messages, tools, _ = provider.requests[-1]
    skills = [e for e in events if e["type"] == "model_call" and e["purpose"] != "route"][-1]["skills"]
    return messages[0].text, {t.name for t in tools}, skills


# --- one part at a time -------------------------------------------------------------------------------


async def test_a_combined_request_that_does_not_fit_is_done_one_part_at_a_time() -> None:
    provider = Local([text("ok")] * 3, route=["swaps", "transfers"], window=between("swaps", "transfers"))
    agent = Agent(CONFIG, provider)
    swaps, transfers = SKILLS.get("swaps"), SKILLS.get("transfers")

    chat = [Message.user(COMBINED)]
    events: list = []
    await agent.step(chat, events=events)
    system, tools, skills = answer_call(provider, events)
    assert skills == {"swaps": "part 1 of 2 (one task at a time)"}
    assert swaps.body in system and transfers.body not in system
    assert "propose_swap" in tools and "propose_transfer" not in tools
    assert LOAD_SKILL not in tools  # the next part comes in its own step, not through load_skill
    assert f'Do this task now: "{swaps.description}"' in system
    assert f'After it, in the next steps: "{transfers.description}"' in system
    assert "tell them which tasks are left" in system  # if it stops early, the user knows what is not done

    chat += [call("propose_swap", "c1"), Message.tool_result("c1", OK)]
    events = []
    await agent.step(chat, events=events)
    system, tools, skills = answer_call(provider, events)
    assert skills == {"transfers": "part 2 of 2 (one task at a time)"}
    assert transfers.body in system and swaps.body not in system
    assert "propose_transfer" in tools and "propose_swap" not in tools
    assert f'Already done in this request: "{swaps.description}"' in system

    chat += [call("propose_transfer", "c2"), Message.tool_result("c2", OK)]
    events = []
    await agent.step(chat, events=events)
    system, tools, skills = answer_call(provider, events)
    assert skills == {"transfers": "part 2 of 2 (one task at a time)"}  # the closing answer keeps the last part
    assert "Every task is done" in system
    assert len(provider.route_requests) == 1  # one routing call for the whole request


async def test_the_parts_follow_the_routers_order() -> None:
    provider = Local([text("ok")], route=["transfers", "swaps"], window=between("swaps", "transfers"))
    events: list = []
    await Agent(CONFIG, provider).step([Message.user(COMBINED)], events=events)
    assert answer_call(provider, events)[2] == {"transfers": "part 1 of 2 (one task at a time)"}


async def test_a_call_to_a_later_parts_tool_moves_to_that_part_instead_of_carrying_both() -> None:
    proposal = ToolCallPart(id="c1", name="propose_transfer", arguments=json.dumps({}))
    provider = Local([calls(proposal), text("ok")], route=["swaps", "transfers"], window=between("swaps", "transfers"))
    events: list = []
    await Agent(CONFIG, provider).step([Message.user(COMBINED)], events=events)
    system, tools, skills = answer_call(provider, events)
    assert skills == {"transfers": "part 1 of 2 (one task at a time)"}
    assert SKILLS.get("swaps").body not in system and "propose_swap" not in tools
    assert f'After it, in the next steps: "{SKILLS.get("swaps").description}"' in system


async def test_a_refused_proposal_keeps_its_part() -> None:
    for result in (Message.tool_result("c1", REFUSED), Message.tool_result("c1", "Blocked.", is_error=True)):
        provider = Local([text("ok")], route=["swaps", "transfers"], window=between("swaps", "transfers"))
        events: list = []
        chat = [Message.user(COMBINED), call("propose_swap", "c1"), result]
        await Agent(CONFIG, provider).step(chat, events=events)
        assert answer_call(provider, events)[2] == {"swaps": "part 1 of 2 (one task at a time)"}


async def test_a_combined_request_that_fits_is_not_split() -> None:
    # Room for these two skills and a chat, but not for every skill: the router still chooses.
    window = instruction_tokens("swaps", "transfers") + REPLY_TOKENS + 2_000
    assert not Agent(CONFIG, Local([], route=[], window=window))._loads_all(Window(window))
    provider = Local([text("ok")], route=["swaps", "transfers"], window=window)
    events: list = []
    await Agent(CONFIG, provider).step([Message.user(COMBINED)], events=events)
    system, tools, skills = answer_call(provider, events)
    assert skills == {"swaps": PICKED, "transfers": PICKED}
    # A payment request's first call offers only the proposals (#554, agent.py _propose), so no load_skill either.
    assert "one part at a time" not in system and {"propose_swap", "propose_transfer"} <= tools and "get_balances" not in tools


async def test_a_window_that_holds_every_skill_loads_them_all_without_routing() -> None:
    # One request that never changes: a local server reads it once, and each message adds only its words.
    provider = Local([text("ok"), text("ok again")], route=["swaps"], window=100_000)
    agent = Agent(CONFIG, provider)
    events: list = []
    await agent.step([Message.user(COMBINED)], events=events)
    await agent.step([Message.user(COMBINED), assistant("ok"), Message.user("what's my balance?")], events=events)
    assert [e["purpose"] for e in events if e["type"] == "model_call"] == ["normal", "normal"]  # no routing call
    (first, first_tools, _), (second, second_tools, _) = provider.requests
    assert first[0].text == second[0].text and first_tools == second_tools
    assert LOAD_SKILL not in {t.name for t in first_tools}
    assert {t.name for t in first_tools} == {t.spec().name for t in CONFIG.tools}  # every tool
    assert "The user asked for something you do not help with" not in first[0].text  # never the refusal skill
    assert agent.first_request() == (first[0].text, first_tools)  # what the server gets the model ready for


async def test_the_finishing_round_loads_no_skill_and_asks_once() -> None:
    """On the finishing round only the loaded skills' proposals and questions are offered: no load_skill, and a call
    to another skill's tool loads nothing and is dropped (#554)."""
    lookup = ToolCallPart(id="b1", name="get_balances", arguments="{}")
    provider = ScriptedProvider([calls(lookup)], route=["transfers"])
    result = await Agent(CONFIG, provider).step([Message.user("send 0.001 eth to ben")], "finish")
    assert provider.calls == 1 and not result.tool_calls
    offered = {t.name for t in provider.requests[0][1]}
    assert "propose_transfer" in offered and "ask_clarification" in offered
    assert all(name.startswith("propose_") or name == "ask_clarification" for name in offered)


async def test_a_hosted_model_routes_whatever_the_window() -> None:
    provider = ScriptedProvider([text("ok")], route=["swaps"])
    events: list = []
    await Agent(CONFIG, provider).step([Message.user(COMBINED)], events=events)
    assert [e["purpose"] for e in events if e["type"] == "model_call"] == ["route", "normal"]


async def test_the_room_kept_for_the_reply_counts() -> None:
    # Room for both skills and the chat with the default reply room, but not with a larger max_tokens, which still
    # leaves room for one of them: half the second skill's size more than the default.
    window = instruction_tokens("swaps", "transfers") + 300 + REPLY_TOKENS
    larger = REPLY_TOKENS + (instruction_tokens("swaps", "transfers") - instruction_tokens("swaps")) // 2
    for max_tokens, parts in ((None, False), (larger, True)):
        provider = Local([text("ok")], route=["swaps", "transfers"], window=window)
        events: list = []
        agent = Agent(CONFIG, provider, default_params=GenerateParams(max_tokens=max_tokens))
        await agent.step([Message.user(COMBINED)], events=events)
        assert ("part 1 of 2 (one task at a time)" in answer_call(provider, events)[2].values()) is parts


async def test_a_hosted_model_is_never_split_or_trimmed() -> None:
    history = []
    for i in range(30):
        history += [Message.user(f"question {i}: " + "tell me about gas fees " * 40), assistant(f"answer {i}")]
    provider = ScriptedProvider([text("ok")], route=["swaps", "transfers"])  # reports no context window
    events: list = []
    await Agent(CONFIG, provider).step([*history, Message.user(COMBINED)], events=events)
    messages, _, _ = provider.requests[-1]
    assert len(messages) == 1 + len(history) + 1
    assert answer_call(provider, events)[2] == {"swaps": PICKED, "transfers": PICKED}


async def test_the_oldest_turns_are_left_out_to_fit_a_local_window() -> None:
    history = []
    for i in range(30):
        history += [Message.user(f"question {i}: " + "tell me about gas fees " * 40), assistant(f"answer {i}")]
    window = instruction_tokens("wallet") + 2000 + REPLY_TOKENS
    provider = Local([text("ok")], route=["wallet"], window=window)
    await Agent(CONFIG, provider).step([*history, Message.user("what's my balance?")])
    messages, _, _ = provider.requests[-1]
    sent = messages[1:]
    assert 2 < len(sent) < len(history)
    assert sent[0].role == "user" and "balance" in sent[-1].text  # whole turns, and the current request


async def test_skills_an_old_turn_loaded_are_left_out_when_they_do_not_fit() -> None:
    # A document read earlier in the chat loads `documents` from its tag; on a small window that skill and the
    # router's `transfers` do not fit together with "send suraj 0.001 eth", so only `transfers` is carried
    # rather than a call the local server would cut silently (2026-11-30, qwen3:8b on 8k).
    old = [Message.user('<document id="d1">rent invoice</document> what is this?'), assistant("An invoice.")]
    window = (instruction_tokens("transfers") + instruction_tokens("transfers", "documents")) // 2 + REPLY_TOKENS
    provider = Local([text("ok")], route=["transfers"], window=window)
    events: list = []
    await Agent(CONFIG, provider).step([*old, Message.user("send suraj 0.001 eth")], events=events)
    system, tools, skills = answer_call(provider, events)
    assert set(skills) == {"transfers"}
    assert SKILLS.get("documents").body not in system and "propose_transfer" in tools


async def test_skills_that_fit_are_all_carried() -> None:
    old = [Message.user('<document id="d1">rent invoice</document> what is this?'), assistant("An invoice.")]
    provider = Local([text("ok")], route=["transfers"], window=100_000)
    events: list = []
    await Agent(CONFIG, provider).step([*old, Message.user("send suraj 0.001 eth")], events=events)
    assert {"transfers", "documents"} <= set(answer_call(provider, events)[2])


async def test_a_call_that_cannot_fit_is_not_sent() -> None:
    # The current request alone is too long for the window: nothing reaches the model, so it never answers from
    # a prompt the server cut (Ollama keeps about half the window and says nothing).
    window = instruction_tokens("transfers") + 200 + REPLY_TOKENS
    provider = Local([text("never sent")], route=["transfers"], window=window)
    events: list = []
    with pytest.raises(ContextWindowError) as raised:
        await Agent(CONFIG, provider).step([Message.user("send suraj 0.001 eth " + "please " * 400)], events=events)
    assert raised.value.window == window and raised.value.needed > window - REPLY_TOKENS
    assert [e["purpose"] for e in events if e["type"] == "model_call"] == ["route"]  # no answer call was made


# --- the parts, from the conversation -----------------------------------------------------------------


def test_the_router_order_is_kept() -> None:
    assert list(SKILLS.parse_route('{"skills": ["transfers", "wallet", "swaps"]}')) == ["transfers", "wallet", "swaps"]


def test_a_request_with_one_task_has_no_parts() -> None:
    chat = [Message.user(COMBINED)]
    assert SKILLS.part({"swaps": "router"}, chat, FINISHING) is None
    assert SKILLS.part({"refusal": "router"}, chat, FINISHING) is None


def test_a_task_without_proposals_is_done_once_one_of_its_tools_answered() -> None:
    routed = {"wallet": "router", "swaps": "router"}
    chat = [Message.user("check my balance, then swap half of my ETH to USDC")]
    assert SKILLS.part(routed, chat, FINISHING) == Part("wallet", (), ("swaps",))
    chat += [call("get_balances", "c1"), Message.tool_result("c1", '{"ok": true, "result": {"ETH": "1"}}')]
    assert SKILLS.part(routed, chat, FINISHING) == Part("swaps", ("wallet",), ())


def test_only_the_current_request_counts() -> None:
    routed = {"swaps": "router", "transfers": "router"}
    earlier = [Message.user("swap 1 ETH to DAI for me please, right now"), call("propose_swap", "c0")]
    chat = [*earlier, Message.tool_result("c0", OK), assistant("Ready."), Message.user(COMBINED)]
    assert SKILLS.part(routed, chat, FINISHING) == Part("swaps", (), ("transfers",))


def test_a_part_keeps_the_skills_the_apps_tags_load() -> None:
    chat = [Message.user('<document id="d1" name="invoice.pdf"/> pay this invoice and then swap the rest to DAI')]
    part = Part("transfers", (), ("swaps",))
    chosen = SKILLS.select(chat, {"transfers": "router", "swaps": "router"}, part)
    assert chosen == {"documents": "the app's tag <document… is in the chat", "transfers": "part 1 of 2 (one task at a time)"}


# --- trimming -------------------------------------------------------------------------------------------


def test_trimming_keeps_whole_turns_and_the_current_request() -> None:
    chat = [
        Message.user("a" * 400), assistant("b" * 400),
        Message.user("c" * 400), call("get_balances", "c1"), Message.tool_result("c1", "d" * 400),
        assistant("e" * 40),
        Message.user("what's my balance now?"),
    ]  # fmt: skip
    window = Window(tokens=600, reply_tokens=0)
    kept, dropped = window.trim("", [], chat, keep=1)
    assert dropped == 1 and kept == chat[2:]  # the tool call stays with its result
    kept, dropped = Window(tokens=100, reply_tokens=0).trim("", [], chat, keep=1)
    assert dropped == 2 and kept == chat[-1:]
    kept, dropped = Window(tokens=1, reply_tokens=0).trim("x" * 1000, [], chat, keep=1)
    assert kept == chat[-1:]  # the current request stays even when it alone does not fit
    assert Window(tokens=100_000).trim("", [], chat, keep=1) == (chat, 0)


def test_a_chat_that_starts_before_any_user_message_is_trimmed_by_turns() -> None:
    chat = [assistant("x" * 800), Message.user("y" * 800), assistant("z"), Message.user("hello")]
    kept, dropped = Window(tokens=500, reply_tokens=0).trim("", [], chat, keep=1)
    assert dropped == 1 and kept == chat[1:]


def test_assistant_text_is_counted() -> None:
    assert Window(1).chat_tokens([Message(role="assistant", parts=[TextPart(text="x" * 200)])]) > 100
