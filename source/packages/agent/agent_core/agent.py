"""Agents: an `AgentConfig` declares one, and `Agent` runs any config on a provider.

A sub-agent never subclasses Agent. It declares a config in its agent.py (prompt, tools, model,
output type) and the registry builds the Agent.
"""

import hashlib
import json
import keyword
import logging
import re
import time
from collections import OrderedDict
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

from pydantic import ValidationError

from agent_core.guardrails.base import InputGuardrail, OutputGuardrail
from agent_core.guardrails.runner import GuardrailRunner
from agent_core.io import AgentInput, AgentResult, BaseOutput, TextOutput
from agent_core.messages import (
    Message,
    ReasoningPart,
    TextPart,
    ToolCallPart,
    ToolSpec,
    Usage,
    arguments_object,
)
from agent_core.providers.base import GenerateParams, InnerStep, ModelResponse, Provider
from agent_core.providers.config import ModelChoice
from agent_core.request import current_request
from agent_core.skills import LOAD_SKILL, Part, SkillSet
from agent_core.tool_text import looks_like_tool_text
from agent_core.tools.base import Tool
from agent_core.tools.registry import ToolRegistry
from agent_core.untrusted import BOUNDARY_RULE, CANARY_LINE, USER_RULE, frame, tag_users
from agent_core.window import REPLY_TOKENS, ContextWindowError, Window

log = logging.getLogger("agent_core.agent")

_NAME = re.compile(r"[a-z][a-z0-9_]*")

ToolChoice = Literal["auto", "none", "required", "finish", "propose"]

# The skills that pay (agent_core/skills.py names): a request routed to one of them gets its proposal first (_propose).
PAYING_SKILLS = frozenset({"transfers", "swaps", "group_payments", "scheduled"})
# An error from the page that the model can correct in the same call: a value in a form the page asks for again.
CORRECTABLE = "INVALID_ARGUMENTS"
# Offered with the proposals on a proposal-only call (_answer): loading the right skill, and withdrawing a card.
PROPOSE_ALSO = frozenset({LOAD_SKILL, "revoke_proposal"})


def finishing_tool(name: str) -> bool:
    """A tool that ends a request on the user's side: a proposal, which leaves a card, or a question with buttons.
    tool_choice "finish" offers only these: the page asks for it on the last tool round, so a model that read the
    request right can still make its card instead of losing it with tools turned off (#554)."""
    return name.startswith("propose_") or name == "ask_clarification"
# Model calls in one step that may load more skills (agent_core/skills.py) before the answer is kept.
MAX_SKILL_ROUNDS = 2
# On a local model, every task skill is loaded (and no routing call is made) when the instructions and tools of
# all of them take at most this share of the window, so the rest is left for the chat. See Agent._loads_all.
ALL_SKILLS_SHARE = 0.75
# Why a skill is loaded in that case, for the debug view.
ALL_FIT = "every skill fits the model's window"
# Routing answers remembered, one per user message (most recent kept), so the later steps of a request
# (after tool results) do not route again. A forgotten one only costs a new routing call.
ROUTE_MEMORY = 256
Purpose = Literal["normal", "repair", "route"]
# Where one call's debugging timeline goes (see Agent); None = not collected.
Events = list[dict[str, Any]] | None

# Said to the model, once, when its reply was a tool call or tool result written as text.
TOOL_TEXT_REPAIR = (
    "Your last reply was a tool call or a tool result written as text, which the app cannot run or show. "
    "You never write tool results yourself: they come only from the tools. To use a tool, call it through "
    "the tools interface. Otherwise answer the user in plain words."
)

# Said to the model, once, when its answer on a payment request's proposal-only call was words with no call. Asking for
# a call ("required") is not enforced on every path: the hosted providers send it as "auto", Ollama has no such option,
# and the local Claude bridge lists the tools in its prompt. Haiku then answered "I've prepared the payment for your
# review" with no card in about one payment request in seven (#588). It is told what its words did, and decides again:
# a refusal or another answer stays words, so a scam is never pushed into a proposal. Hosted models only: there the
# extra call costs seconds; on a model on this machine it costs most of a minute, and those answered with a call.
# The user's newest message decides, not the request's first one: "ok great" after a confirmed payment is routed as
# part of that payment (a short reply), and "if the user asked for this payment" made Haiku propose the paid payment
# again in 3 of 4 runs (0 of 4 without this call); the page refuses it (#503) but shows a "send again?" card.
PROPOSE_REPAIR = (
    "Your last reply made no card: only a tool call does, and no payment was proposed or prepared. "
    "If the user's newest message asks for a payment, call the proposal tool now; anything missing or unclear can be "
    "left out, and the app asks the user about it. If it does not ask for a new payment, or you are declining, reply "
    "again in plain words. Never propose a payment again that a card in this chat shows as sent or confirmed, and do "
    "not say that anything was prepared."
)


@dataclass(frozen=True, kw_only=True)
class AgentConfig:
    """Everything that defines an agent. Checked when created, so a broken sub-agent fails at
    import instead of mid-conversation."""

    name: str  # snake_case, unique among the app's agents
    description: str  # what the agent is for; shown in listings, later used to route requests
    # Required, even if empty: agent_core picks no checks itself, and an agent should never end up
    # without guardrails because nobody chose any.
    input_guardrails: Sequence[InputGuardrail]
    output_guardrails: Sequence[OutputGuardrail]
    # The instructions: either one fixed system prompt, or skills (agent_core/skills.py), whose
    # always-loaded files are the base prompt and whose other files each call loads only when needed,
    # with only their tools. Not both.
    system_prompt: str = ""
    skills: SkillSet | None = None
    model: ModelChoice = field(default_factory=ModelChoice)
    tools: Sequence[Tool] = ()
    output_type: type[BaseOutput] = TextOutput
    max_turns: int = 8  # model calls in one run() before giving up
    params: GenerateParams = field(default_factory=GenerateParams)
    # Put each user message between <user_message> tags in what the model sees, with USER_RULE in the
    # system prompt (agent_core/untrusted.py). For agents that read the user's own words, not for
    # agents whose "user" message is text the app builds (the document agents).
    tag_user_messages: bool = False

    def __post_init__(self) -> None:
        # Freeze the sequences first: the checks below iterate them, which would use up a
        # generator and leave the agent with no tools or guardrails. Frozen, they can't be
        # changed after they were checked either.
        for name in ("tools", "input_guardrails", "output_guardrails"):
            object.__setattr__(self, name, tuple(getattr(self, name)))
        if not _NAME.fullmatch(self.name) or keyword.iskeyword(self.name):
            raise ValueError(f"agent name must be snake_case, not {self.name!r}")
        if not self.description.strip():
            raise ValueError(f"agent {self.name!r} needs a description")
        if self.skills is None and not self.system_prompt.strip():
            raise ValueError(f"agent {self.name!r} needs a system prompt")
        if self.skills is not None:
            self._check_skills(self.skills)
        if not (isinstance(self.output_type, type) and issubclass(self.output_type, BaseOutput)):
            # ValueError like every other config problem, so callers catch one type.
            raise ValueError(f"agent {self.name!r}: output_type must subclass BaseOutput")  # noqa: TRY004
        if issubclass(self.output_type, TextOutput) and set(self.output_type.model_fields) != {
            "text"
        }:
            raise ValueError(
                f"agent {self.name!r}: a TextOutput subclass cannot add fields; "
                "subclass BaseOutput for structured output"
            )
        if self.max_turns < 1:
            raise ValueError(f"agent {self.name!r}: max_turns must be at least 1")
        if self.params.response_schema is not None:
            raise ValueError(
                f"agent {self.name!r}: response_schema comes from output_type, not from params"
            )
        for tool in self.tools:
            try:
                tool.spec()
            except Exception as e:  # report which agent has the broken tool
                raise ValueError(f"agent {self.name!r}: tool {tool!r} is incomplete: {e}") from e
        try:
            ToolRegistry(self.tools)  # the one place that rejects duplicate tool names
        except ValueError as e:
            # error-message-ok: for developers writing a sub-agent, not for users
            raise ValueError(f"agent {self.name!r}: {e}") from e
        for kind, guardrails, base in (
            ("input", self.input_guardrails, InputGuardrail),
            ("output", self.output_guardrails, OutputGuardrail),
        ):
            wrong = [g for g in guardrails if not isinstance(g, base)]
            if wrong:
                raise ValueError(f"agent {self.name!r}: not {kind} guardrails: {wrong}")

    def _check_skills(self, skills: SkillSet) -> None:
        if self.system_prompt.strip():
            raise ValueError(
                f"agent {self.name!r}: with skills, the base prompt is the always-loaded skills; "
                "leave system_prompt empty"
            )
        if not skills.base_prompt().strip():
            raise ValueError(
                f"Agent {self.name!r} has no always-loaded skill. Set always: true in the header of the skill "
                "with its base instructions."
            )
        declared = {tool.spec().name for tool in self.tools}
        if LOAD_SKILL in declared:
            raise ValueError(
                f"Agent {self.name!r} has a tool named {LOAD_SKILL!r}, the name of its own tool for loading "
                "skills. Rename that tool."
            )
        if unknown := sorted(skills.tool_names() - declared):
            raise ValueError(
                f"Agent {self.name!r}: its skills name tools it does not have ({', '.join(unknown)}). Add them "
                "to the agent's tools, or remove them from the skill files."
            )
        # A tool no skill names would never be offered: the model could never call it.
        if unused := sorted(declared - skills.tool_names()):
            raise ValueError(
                f"Agent {self.name!r}: no skill names these tools ({', '.join(unused)}), so the model could "
                "never call them. Add each one to the tools of one skill."
            )

    @property
    def text_output(self) -> bool:
        """True when the agent answers in free text rather than JSON."""
        return issubclass(self.output_type, TextOutput)


class Agent:
    """Runs one AgentConfig on one provider.

    Keeps no conversation and no per-run state, so one Agent can serve many requests: the
    conversation comes in as AgentInput.history and goes back out, updated, as AgentResult.trace.
    Pass a list as `events` to collect a timeline (debugging, evals): one entry per guardrail verdict
    and per model call (with its purpose, timing, stop reason, warnings, request and response).
    Guardrails run through GuardrailRunner, so a guardrail that crashes blocks.
    """

    def __init__(
        self,
        config: AgentConfig,
        provider: Provider,
        *,
        default_params: GenerateParams | None = None,  # app-wide settings; config.params override
    ) -> None:
        self.config = config
        self.provider = provider
        self.tools = ToolRegistry(config.tools)
        self._known = _known_tools(self.tools)
        self.guardrails = GuardrailRunner(config.input_guardrails, config.output_guardrails)
        base = default_params or GenerateParams()
        self.params = base.model_copy(update=config.params.model_dump(exclude_unset=True))
        self.skills = config.skills
        self._routes: OrderedDict[str, dict[str, str]] = OrderedDict()  # see ROUTE_MEMORY
        # The tools that finish a task: kind "proposal" in packages/contracts/tools/agent-tools.json, read the
        # way the tool-call guardrail reads it. A request done one part at a time moves to its next part once
        # one of these succeeded (agent_core/skills.py).
        self._finishing = frozenset(t.spec().name for t in config.tools if getattr(t, "kind", None) == "proposal")
        # With skills, the base prompt is the always-loaded ones; request_for() adds the others per call.
        prompt = self.skills.base_prompt() if self.skills is not None else config.system_prompt
        if config.text_output:
            self._schema: dict[str, Any] | None = None
            self.system_prompt = prompt
        else:
            self._schema = config.output_type.model_json_schema()
            self.system_prompt = prompt + _answer_format(self._schema)
        if config.tools:
            # From the first call, not only once a tool result arrives: a system prompt that changes
            # mid-conversation stops model servers from reusing the conversation's start.
            self.system_prompt += BOUNDARY_RULE
        if config.tag_user_messages:
            self.system_prompt += USER_RULE + CANARY_LINE

    def request_for(self, loaded: Iterable[str] = (), *, offer_load: bool = True) -> tuple[str, list[ToolSpec]]:
        """The system prompt and tool specs of a call with these optional skills loaded: the base
        prompt, then the skills' text (after the base, so every call starts with the same bytes and
        model servers can reuse that work), and the tools of the always-loaded and loaded skills, plus
        `load_skill` for the others unless offer_load is False. An agent without skills: its one
        prompt and every tool."""
        if self.skills is None:
            return self.system_prompt, self.tools.specs()
        chosen = set(loaded)
        extra = self.skills.skills_prompt(chosen)
        system = f"{self.system_prompt}\n\n{extra}" if extra else self.system_prompt
        offered = self.skills.tools_for(chosen)
        specs = [s for s in self.tools.specs() if s.name in offered]
        if offer_load and (load := self.skills.load_tool(chosen)):
            specs.append(load)
        return system, specs

    def every_skill(self) -> list[str]:
        """The optional skills a call loads when it loads all of them: every task skill, never the refusal
        (the base instructions' scope rule and the topic check cover an off-topic message)."""
        if self.skills is None:
            return []
        return [s.name for s in self.skills.optional if s.route != "refusal"]

    def _loads_all(self, window: Window | None) -> bool:
        """Whether every call loads every task skill instead of routing: only on a local model (a fixed
        window) whose window holds all of them with ALL_SKILLS_SHARE to spare for the chat.

        A local model server reuses the work it did on the start of the previous request. Skills chosen per
        message change the request right after the always-loaded instructions, so a message whose skills
        differ from the last one's is read again from there (thousands of tokens, tens of seconds on a
        laptop), and the routing call in between is one more prompt to hold. One request that never changes
        is read once; each later message adds only its own words. Hosted models keep routing: they bill
        every token, and their caches are not limited to one prompt."""
        if window is None or self.skills is None:
            return False
        prompt, specs = self.request_for(self.every_skill(), offer_load=False)
        return window.instruction_tokens(prompt, specs) <= ALL_SKILLS_SHARE * window.budget

    def first_request(self) -> tuple[str, list[ToolSpec]]:
        """The system prompt and tools of the first model call of every user message, as sent: for a
        provider that gets ready for one prompt before the first message (agent_core/providers/base.py
        prepare). The routing call when the agent routes, else the answer call."""
        if self._loads_all(self._window()):
            return self.request_for(self.every_skill(), offer_load=False)
        if (route := self.route_system()) is not None:
            return route, []
        return self.request_for()

    def route_system(self) -> str | None:
        """The routing call's system prompt as sent (agent_core/skills.py), or None when the agent does not
        route: for providers that get ready for a prompt before its first call."""
        prompt = self.skills.route_prompt() if self.skills is not None else None
        if prompt is None:
            return None
        return tag_users([Message.system(prompt)])[0].text if self.config.tag_user_messages else prompt

    async def run(
        self,
        inp: AgentInput,
        *,
        events: Events = None,
    ) -> AgentResult:
        """Full loop: model and server-side tools until a final answer or max_turns."""
        started = time.perf_counter()
        skills: list[str] = []  # filled by _call: the optional skills the last model call had
        result = await self._run(inp, events, skills)
        incoming = _incoming(inp.history, self._known, new_user_message=True)
        self._log("run", result, started, incoming, skills)
        return result

    async def step(
        self,
        conversation: list[Message],
        tool_choice: ToolChoice | None = None,
        *,
        events: Events = None,
    ) -> AgentResult:
        """One model call, no tool execution: for callers that run the tools themselves, somewhere
        else, and send the results back in the next call's `conversation`.

        Returns the requested tool calls with no output, or the final answer as `output`.
        Guardrails still run on both sides. Tool results sent back by the caller are in
        `conversation`, so input guardrails see them before the model does.
        """
        started = time.perf_counter()
        skills: list[str] = []
        result = await self._step(conversation, tool_choice, events, skills)
        self._log("step", result, started, _incoming(conversation, self._known), skills)
        return result

    # --- internals ----------------------------------------------------------------------------

    def _log(
        self, mode: str, result: AgentResult, started: float, incoming: str, skills: Sequence[str] = ()
    ) -> None:
        """One line per call: which agent, what came in, what the model did. No content: no user
        text, tool arguments' values, tool output or answer text."""
        parts = [
            f"agent={self.config.name}",
            mode,
            f"in=[{incoming}]",
            f"stop={result.stop_reason}",
        ]
        if self.skills is not None:
            parts.append(f"skills=[{','.join(skills)}]")
        if result.tool_calls:
            parts.append(f"tool_calls=[{_calls_summary(result.tool_calls, self._known)}]")
        parts.append(f"output={_output_summary(result)}")
        if result.blocked_reason:
            parts.append(f'reason="{result.blocked_reason}"')
        parts.append(f"tokens={result.usage.input_tokens}/{result.usage.output_tokens}")
        parts.append(f"{(time.perf_counter() - started) * 1000:.0f}ms")
        level = (
            logging.WARNING if result.stop_reason in ("blocked", "invalid_output") else logging.INFO
        )
        log.log(level, " ".join(parts))

    async def _run(self, inp: AgentInput, events: Events, skills: list[str]) -> AgentResult:
        if blocked := await self._blocked_input(inp, events):
            return blocked

        # Drop old system messages: a previous result's trace starts with one, and we add ours.
        conversation = [*(m for m in inp.history if m.role != "system"), Message.user(inp.message)]
        system = Message.system(self.system_prompt)
        usage = Usage()
        calls: list[ToolCallPart] = []
        stop_reason: Literal["completed", "max_turns"] = "max_turns"

        # An agent with no tools always answers in its output shape, so the provider can enforce the
        # schema from the first call (a grammar on llama-server) instead of only on a repair call.
        first_schema = self._schema if self._schema is not None and not self.tools.specs() else None
        for _ in range(self.config.max_turns):
            response, system = await self._call(conversation, None, events, skills, first_schema)
            usage += response.usage
            conversation.append(response.to_message())
            if not response.tool_calls:
                stop_reason = "completed"
                break
            calls += response.tool_calls
            for call in response.tool_calls:
                conversation.append(await self.tools.call(call))

        # The trace starts with the system prompt of the last call: the reply checks compare the
        # answer with the instructions the model actually had.
        messages = [system, *conversation]
        result = AgentResult(tool_calls=calls, trace=messages, usage=usage, stop_reason=stop_reason)
        if stop_reason == "completed":
            result = await self._finish(result, events)
        return await self._checked_output(inp, result, events)

    async def _step(
        self, conversation: list[Message], tool_choice: ToolChoice | None, events: Events, skills: list[str]
    ) -> AgentResult:
        previous = [m for m in conversation if m.role != "system"]
        if previous and previous[-1].role == "user":
            inp = AgentInput(message=previous[-1].text, history=previous[:-1])
        else:
            inp = AgentInput(message="", history=previous)
        if blocked := await self._blocked_input(inp, events):
            return blocked.model_copy(update={"trace": previous})

        response, system = await self._call(previous, tool_choice, events, skills)
        messages = [system, *previous, response.to_message()]
        result = AgentResult(
            tool_calls=response.tool_calls,
            trace=messages,
            usage=response.usage,
            stop_reason="completed",
        )
        if not response.tool_calls:
            result = await self._finish(result, events)
        checked = await self._checked_output(inp, result, events)
        if checked.stop_reason == "blocked":
            return checked.model_copy(update={"trace": previous, "tool_calls": []})
        return checked

    async def _call(
        self,
        conversation: list[Message],
        tool_choice: ToolChoice | None,
        events: Events,
        skills: list[str],
        response_schema: dict[str, Any] | None = None,
    ) -> tuple[ModelResponse, Message]:
        """The model's answer to this conversation (no system message in it), and the system message it
        was sent with.

        An agent with skills first asks the model which skills the user's request needs (`_route`, once
        per user message), and the call carries those and the ones SkillSet.select adds. When the model
        calls `load_skill`, or calls a tool of a skill that is not loaded, that answer is dropped and the
        model is asked again with those skills loaded, at most MAX_SKILL_ROUNDS times, so it never acts
        on a task without that task's instructions. `load_skill` calls never leave this method. `skills`
        gets the optional skills of the last call, for the log line. The returned usage includes the
        routing call's.

        On a local model (a fixed context window, agent_core/window.py), a request whose skills do not fit
        together is done one part at a time (`_part`), and the oldest turns of the chat are left out of a
        call that would not fit otherwise (`_fit`). Hosted models get neither."""
        window = self._window()
        if self.skills is None:
            system = Message.system(self.system_prompt)
            sent = self._fit(window, system.text, self.request_for()[1], conversation)
            return await self._answer([system, *sent], tool_choice, events, response_schema), system
        if self._loads_all(window):
            chosen = dict.fromkeys(self.every_skill(), ALL_FIT)
            prompt, specs = self.request_for(chosen, offer_load=False)
            system = Message.system(prompt)
            response = await self._answer(
                [system, *self._fit(window, prompt, specs, conversation)], tool_choice, events, response_schema,
                specs=specs, skills=chosen,
            )  # fmt: skip
            skills[:] = list(chosen)
            return response, system
        routed, usage = await self._route(conversation, events)
        if self.skills.refusal in routed and any(getattr(g, "decides_scope", False) for g in self.config.input_guardrails):
            # The topic check (a classifier, before any model) let this message through: the router's "refusal" is a
            # second, weaker opinion. qwen3:1.7b's router sent "Is it safe to share my seed phrase with support?" to the
            # refusal, and the answer copied its instructions (#554). One check decides the topic.
            routed = {}
        chosen = self.skills.select(conversation, routed)
        part = self._part(window, conversation, routed, chosen)
        if part is not None:
            chosen = self.skills.select(conversation, routed, part)
        chosen = self._narrowed(window, conversation, routed, chosen, part)
        # Not for a request done one part at a time: a call to a later part's tool moves to that part (_part).
        only: frozenset[str] | None = None
        if tool_choice in (None, "auto") and part is None:
            retry = _refused_tools(conversation)
            if retry:
                tool_choice, only = "propose", retry
            elif _propose(conversation, routed):
                tool_choice = "propose"
        note = ""
        # One part at a time: the next parts come in their own steps. On the finishing round only proposals and
        # questions are offered, so no skill is loaded and the model is not asked again.
        offer_load = part is None and tool_choice != "finish"
        for round_ in range(MAX_SKILL_ROUNDS + 1):
            last = round_ == MAX_SKILL_ROUNDS or tool_choice == "finish"
            prompt, specs = self.request_for(chosen, offer_load=offer_load and not last)
            if part is not None:
                prompt = f"{prompt}\n\n{self.skills.part_note(part)}"
            system = Message.system(prompt)
            response = await self._answer(
                [system, *self._fit(window, prompt, specs, conversation)], tool_choice, events, response_schema,
                specs=specs, skills=chosen, purpose="repair" if note else "normal", why=note, only=only,
            )  # fmt: skip
            usage += response.usage
            if last:
                break
            asked = self._skills_asked(response, chosen)
            if part is not None and (ahead := next((s for s in asked if s in part.after), None)):
                # It went on to a later part: that part's skill replaces this one, as both would not fit.
                part = part.moved_to(ahead)
                chosen = self.skills.select(conversation, routed, part)
                note = f"asked again with the part it went on to: {ahead}"
            elif asked:
                chosen.update(asked)
                note = "asked again with the skills it needed: " + ", ".join(asked)
            elif any(c.name == LOAD_SKILL for c in response.tool_calls):
                offer_load = False  # it asked for nothing new: ask again without the tool
                note = "asked again: it called load_skill for nothing new"
            else:
                break
        skills[:] = list(chosen)
        return _without_load_calls(response).model_copy(update={"usage": usage}), system

    def _window(self) -> Window | None:
        """The model's context window when this app set a fixed one (local model servers); None for hosted
        models, whose calls are never split or trimmed."""
        tokens = self.provider.info().context_window
        return Window(tokens, self.params.max_tokens or REPLY_TOKENS) if tokens else None

    def _part(
        self, window: Window | None, conversation: list[Message], routed: dict[str, str], chosen: dict[str, str]
    ) -> Part | None:
        """The part this step does when the request is done one part at a time: on a local model whose
        window cannot hold the current request with all its skills (earlier turns may be left out, so they
        do not count). None otherwise, and for a request with one task."""
        if window is None or self.skills is None:
            return None
        prompt, specs = self.request_for(chosen)
        if window.fits(prompt, specs, current_request(conversation)):
            return None
        return self.skills.part(routed, conversation, self._finishing)

    def _narrowed(
        self,
        window: Window | None,
        conversation: list[Message],
        routed: dict[str, str],
        chosen: dict[str, str],
        part: Part | None,
    ) -> dict[str, str]:
        """`chosen`, or, on a local model whose window cannot hold all of it with the current request, only the
        skills this request needs: the router's choice (or this part's skill) and the skill of each tool the
        request already used. The others come from context triggers anywhere in the chat, often in turns
        that are left out anyway; carrying them is what made a short "send Suraj 0.001 ETH" overflow an 8k
        window after a history question (2026-11-30)."""
        if window is None or self.skills is None:
            return chosen
        request = current_request(conversation)
        prompt, specs = self.request_for(chosen)
        if window.fits(prompt, specs, request):
            return chosen
        needed = {part.current} if part is not None else set(routed)
        needed |= {o for m in request for c in m.tool_calls if (o := self.skills.owner(c.name))}
        narrowed = {s: why for s, why in chosen.items() if s in needed}
        if narrowed != chosen:
            log.info(
                "agent=%s left out skills %s to fit a %d-token window",
                self.config.name, ",".join(s for s in chosen if s not in narrowed), window.tokens,
            )  # fmt: skip
        return narrowed

    def _fit(
        self, window: Window | None, system: str, specs: list[ToolSpec], conversation: list[Message]
    ) -> list[Message]:
        """The conversation to send: on a local model, without its oldest turns when the call would not fit
        the window otherwise (the current request always stays); as it is for hosted models. A call that still
        does not fit is not sent (ContextWindowError): a local server would cut it silently."""
        if window is None:
            return conversation
        kept, dropped = window.trim(system, specs, conversation, len(current_request(conversation)))
        if dropped:
            log.info(
                "agent=%s left out the %d oldest turn(s) to fit a %d-token window",
                self.config.name, dropped, window.tokens,
            )  # fmt: skip
        needed = window.tokens_for(system, specs, kept)
        if needed > window.budget:
            log.warning("agent=%s call not sent: needs about %d tokens, window %d", self.config.name, needed, window.tokens)
            raise ContextWindowError(needed, window.tokens)
        return kept

    async def _route(self, conversation: list[Message], events: Events) -> tuple[dict[str, str], Usage]:
        """The skills the model says the user's current request needs ({skill: why}), and the routing
        call's usage. One call per user message: the answer is remembered for the request's later
        steps. An answer that names nothing usable gives no skills (the answer call can still load one
        through `load_skill`). A call that fails raises like any model call: the answer call would fail
        the same way, and a paid provider would be charged for both."""
        assert self.skills is not None
        prompt = self.skills.route_prompt()
        messages = self.skills.route_messages(conversation)
        if prompt is None or not messages:
            return {}, Usage()
        key = hashlib.sha256(json.dumps([[m.role, m.text] for m in messages]).encode()).hexdigest()
        if (known := self._routes.get(key)) is not None:
            self._routes.move_to_end(key)
            return {name: f"{why}, remembered from its first step" for name, why in known.items()}, Usage()
        response = await self._generate(
            [Message.system(prompt), *messages], None, events, self.skills.route_schema(), purpose="route", specs=[]
        )
        routed = self.skills.parse_route(response.text)
        if events is not None and events and events[-1].get("purpose") == "route":
            events[-1]["route"] = {"usable": routed is not None, "skills": list(routed or {})}  # the router's order
        if routed is None:
            log.warning("agent=%s routing answer named no skill it may answer", self.config.name)
            routed = {}
        self._routes[key] = routed
        while len(self._routes) > ROUTE_MEMORY:
            self._routes.popitem(last=False)
        return routed, response.usage

    def _skills_asked(self, response: ModelResponse, chosen: dict[str, str]) -> dict[str, str]:
        """The optional skills this answer asks for that are not loaded: through load_skill, or by
        calling a tool only a skill not loaded offers. Reasons name only declared skills and tools."""
        assert self.skills is not None
        offered = self.skills.tools_for(chosen)
        optional = {s.name for s in self.skills.optional}
        asked: dict[str, str] = {}
        for call in response.tool_calls:
            if call.name == LOAD_SKILL:
                name = arguments_object(call.arguments).get("skill")
                if isinstance(name, str) and name in optional and name not in chosen:
                    asked[name] = "the model asked for it"
            elif call.name not in offered and (owner := self.skills.owner(call.name)):
                if owner not in chosen:
                    asked[owner] = f"the model called {call.name}"
        return asked

    async def _answer(
        self,
        messages: list[Message],
        tool_choice: ToolChoice | None,
        events: Events,
        response_schema: dict[str, Any] | None = None,
        *,
        specs: list[ToolSpec] | None = None,
        skills: dict[str, str] | None = None,
        purpose: Purpose = "normal",
        why: str = "",
        only: frozenset[str] | None = None,
    ) -> ModelResponse:
        """One model call. A reply that is a tool call or tool result written as text (agent_core/
        tool_text.py) gets one more call with a note saying so; the note stays out of the trace.

        tool_choice "finish": only the finishing tools among `specs` are offered (the provider gets "auto"), and a
        call to any other tool is dropped from the answer, so the caller never runs it."""
        specs = self.request_for()[1] if specs is None else specs
        if tool_choice == "propose":
            # Only the proposals, and one must be called: the page asks the user about anything missing (#554). Also
            # load_skill, so a request the router sent to the wrong payment skill ("send ... on 2027-01-15", routed to
            # transfers) can still load the right one, and revoke_proposal, so "sorry, I meant Meera" can withdraw the
            # card it replaces (held-out set: both lost their calls to this filter).
            # `only`: the tools the page refused in the step before, offered once more (_refused_tools).
            offered = [s for s in specs if (s.name in only if only is not None else s.name.startswith("propose_") or s.name in PROPOSE_ALSO)]
            if not offered:
                return await self._answer(messages, "auto", events, response_schema, specs=specs, skills=skills, purpose=purpose, why=why)
            response = await self._answer(
                messages, "required", events, response_schema, specs=offered, skills=skills, purpose=purpose,
                why=why or "a payment request: its proposal first",
            )  # fmt: skip
            kept = _only_calls_to(response, {s.name for s in offered})
            if kept.tool_calls:
                return kept
            if kept.text.strip() and not response.tool_calls and only is None and not self.provider.info().runs_locally:
                # Words and no call: once more with a note saying what the words did (PROPOSE_REPAIR, #588). Not
                # after a refused call (`only`): that retry is the one more call, and its words are the answer.
                again = await self._answer(
                    [*messages, Message.user(PROPOSE_REPAIR)], "required", events, response_schema, specs=offered,
                    skills=skills, purpose="repair", why="words and no proposal on the proposal-only call",
                )  # fmt: skip
                usage = response.usage + again.usage
                second = _only_calls_to(again, {s.name for s in offered})
                if second.tool_calls or second.text.strip():
                    return second.model_copy(update={"usage": usage})
                return kept.model_copy(update={"usage": usage})
            if kept.text.strip() and not response.tool_calls:
                return kept
            # No proposal and no words of its own (its other calls were dropped, or it said nothing): a follow-up such
            # as "sorry, I meant Meera" got an empty reply in the held-out set. Ask again with every tool (#554).
            retry = await self._answer(
                messages, "auto", events, response_schema, specs=specs, skills=skills, purpose="repair",
                why="no proposal on the proposal-only call: every tool offered again",
            )  # fmt: skip
            return retry.model_copy(update={"usage": response.usage + retry.usage})
        if tool_choice == "finish":
            offered = [s for s in specs if finishing_tool(s.name)]
            response = await self._answer(
                messages, "auto", events, response_schema, specs=offered, skills=skills, purpose=purpose,
                why=why or "last tool round: only proposals and questions are offered",
            )  # fmt: skip
            return _only_calls_to(response, {s.name for s in offered})
        response = await self._generate(
            messages, tool_choice, events, response_schema, purpose, why, specs=specs, skills=skills
        )
        if response.tool_calls or not specs or not looks_like_tool_text(response.text):
            return response
        retry = await self._generate(
            [*messages, Message.user(TOOL_TEXT_REPAIR)], tool_choice, events, response_schema, purpose="repair",
            specs=specs, skills=skills,
        )  # fmt: skip
        return retry.model_copy(update={"usage": response.usage + retry.usage})

    async def _generate(
        self,
        messages: list[Message],
        tool_choice: ToolChoice | None,
        events: Events,
        response_schema: dict[str, Any] | None = None,
        purpose: Purpose = "normal",
        why: str = "",
        *,
        specs: list[ToolSpec] | None = None,  # the tools offered; None: what request_for() offers
        skills: dict[str, str] | None = None,  # the optional skills loaded and why, for the debug view
    ) -> ModelResponse:
        update: dict[str, Any] = {}
        if tool_choice is not None:
            update["tool_choice"] = tool_choice
        if response_schema is not None:
            update["response_schema"] = response_schema
        if purpose == "route":
            update["lane"] = "route"  # its own zkAPI client with Tor (providers/lanes.py, #298)
        params = self.params.model_copy(update=update) if update else self.params
        if specs is None:
            specs = self.request_for()[1]
        # Tool results go to the model between random-code markers it is told never to obey; the
        # caller's messages (trace, guardrails) keep them unchanged. See agent_core/untrusted.py.
        messages = frame(messages)
        if self.config.tag_user_messages:
            messages = tag_users(messages)
        started = time.perf_counter()
        response = await self.provider.generate(messages, specs, params)
        duration_ms = round((time.perf_counter() - started) * 1000, 1)
        if events is not None:
            events.append({
                "type": "model_call",
                # "repair": a second try after an answer of the wrong shape; "route": choosing skills
                "purpose": purpose,
                "duration_ms": duration_ms,
                "stop_reason": response.stop_reason,
                "usage": response.usage.model_dump(mode="json"),
                "warnings": self._call_warnings(response, params),
                "inner": [step.model_dump(mode="json") for step in _inner(response, why)],
                **({"skills": dict(skills or {})} if self.skills is not None else {}),
                "request": {
                    "messages": [m.model_dump(mode="json") for m in messages],
                    "tools": [s.model_dump(mode="json") for s in specs],
                    "params": params.model_dump(mode="json"),
                },
                "response": response.model_dump(mode="json", exclude={"inner"}),
            })  # fmt: skip
        return response

    def _call_warnings(self, response: ModelResponse, params: GenerateParams) -> list[str]:
        """Problems the model server does not report as errors: a cut-off reply, and a request
        that (nearly) filled the context window, past which local servers drop text silently."""
        warnings = []
        if response.stop_reason == "max_tokens":
            limit = f" ({params.max_tokens})" if params.max_tokens else ""
            warnings.append(f"reply cut off at the token limit{limit}")
        window = self.provider.info().context_window
        used = response.usage.input_tokens + response.usage.output_tokens
        if window and used >= 0.9 * window:
            warnings.append(
                f"used {used} of {window} context tokens; past the limit the model server "
                "drops text without saying so"
            )
        return warnings

    async def _finish(self, result: AgentResult, events: Events) -> AgentResult:
        """Turn the model's final answer (the last message of the trace) into the output type.

        Free-text agents take the text as it is. Structured agents get one repair call when the
        answer doesn't validate: the validation error goes back to the model (never the raw
        answer to the caller), and a valid repaired answer replaces the bad one in the trace.
        """
        output_type = self.config.output_type
        text = result.trace[-1].text
        if self.config.text_output:
            return result.model_copy(update={"output": output_type(text=text)})

        output, error = _parse(output_type, text)
        if output is not None:
            return result.model_copy(update={"output": output})

        repair = [
            *result.trace,
            Message.user(
                f"Your last reply was not a valid {output_type.__name__} ({error}). Reply again "
                "with only a JSON object that matches the JSON Schema in your instructions."
            ),
        ]
        response = await self._generate(
            repair, "none", events, response_schema=self._schema, purpose="repair",
            why=f"asked again: the last answer was not a valid {output_type.__name__} ({error})",
        )  # fmt: skip
        # The repair request stays out of the trace; only the new answer replaces the old one.
        answer = Message(role="assistant", parts=[TextPart(text=response.text)])
        update: dict[str, Any] = {
            "trace": [*result.trace[:-1], answer],
            "usage": result.usage + response.usage,
        }
        output, error = _parse(output_type, response.text)
        if output is None:
            update["stop_reason"] = "invalid_output"
            update["blocked_reason"] = (
                f"the model's answer did not match {output_type.__name__}: {error}"
            )
        else:
            update["output"] = output
        return result.model_copy(update=update)

    async def _blocked_input(self, inp: AgentInput, events: Events) -> AgentResult | None:
        verdict = await self.guardrails.check_input(inp, events)
        if verdict.allowed:
            return None
        # Hand the conversation back unchanged, so a caller that stores the trace doesn't lose it.
        return AgentResult(
            trace=list(inp.history),
            stop_reason="blocked",
            blocked_reason=verdict.reason,
            user_hint=verdict.user_hint,
        )

    async def _checked_output(
        self, inp: AgentInput, result: AgentResult, events: Events
    ) -> AgentResult:
        verdict = await self.guardrails.check_output(result, events)
        if verdict.allowed:
            return result
        # Withhold the output and hand back the conversation as it was before this run,
        # so the blocked text never reaches the model again. tool_calls and usage stay:
        # those tools did run and those tokens were spent.
        return result.model_copy(
            update={
                "output": None,
                "trace": list(inp.history),
                "stop_reason": "blocked",
                "blocked_reason": verdict.reason,
                "user_hint": verdict.user_hint,
            }
        )


# Logs and error messages are built from names the agent itself declares (tool names, their
# parameters, output fields). Names the model made up are counted, never printed: they are
# model-written text, which may be anything, a secret included.

KnownTools = dict[str, frozenset[str]]  # tool name -> its declared parameter names


def _known_tools(tools: ToolRegistry) -> KnownTools:
    return {spec.name: frozenset(spec.parameters.get("properties", {})) for spec in tools.specs()}


def _call_summary(call: ToolCallPart, known: KnownTools) -> str:
    if call.name not in known:
        return "unknown tool"
    try:
        args = json.loads(call.arguments or "{}")
    except ValueError:
        return f"{call.name}(invalid JSON)"
    if not isinstance(args, dict):
        return f"{call.name}(not an object)"
    names = [n for n in args if n in known[call.name]]
    unknown = len(args) - len(names)
    return f"{call.name}({','.join(names)}{f', +{unknown} unknown' if unknown else ''})"


def _calls_summary(calls: Sequence[ToolCallPart], known: KnownTools) -> str:
    return ", ".join(_call_summary(c, known) for c in calls)


def _output_summary(result: AgentResult) -> str:
    output = result.output
    if output is None:
        return "none"
    if isinstance(output, TextOutput):
        return f"text({len(output.text)} chars)"
    return f"{type(output).__name__}({','.join(type(output).model_fields)})"


def _incoming(
    conversation: Sequence[Message], known: KnownTools, new_user_message: bool = False
) -> str:
    """What this call is answering: a user message, or the results of the tool calls made in the
    previous step (name and ok/error each, never the content)."""
    if new_user_message or not conversation or conversation[-1].role == "user":
        return "user message"
    if conversation[-1].role != "tool":
        return conversation[-1].role
    names = {
        call.id: call.name for m in conversation if m.role == "assistant" for call in m.tool_calls
    }
    tail: list[Message] = []  # the tool messages at the end, newest first
    for m in reversed(conversation):
        if m.role != "tool":
            break
        tail.append(m)
    results = []
    for m in reversed(tail):
        for r in m.tool_results:
            name = names.get(r.tool_call_id)
            shown = name if name in known else "unknown tool"
            results.append(f"{shown}:{'error' if r.is_error else 'ok'}")
    return "tool results " + ", ".join(results)


def _propose(conversation: list[Message], routed: Iterable[str] | None) -> bool:
    """Whether this call offers only the proposal tools, with a call required (#554). A small model routed to a payment
    asked its own question with currency buttons, converted dollars, or looked things up, and never reached the
    proposal, which checks everything itself and has the page ask the user about anything missing. So:
    the first call after the user's message, when routing picked a skill that pays. Only when every skill the router
    picked pays: a request that also reads or checks something ("what's my balance,
    then send half to Ben") keeps every tool, and so does a router that was unsure and picked more. The same for
    every model. Not on the last tool round (the page asks for "finish" then)."""
    picked = set(routed or ())
    if not picked or not picked <= PAYING_SKILLS:
        return False
    newest = max((i for i, m in enumerate(conversation) if m.role == "user"), default=-1)
    return newest >= 0 and newest == len(conversation) - 1


def _refused_tools(conversation: list[Message]) -> frozenset[str] | None:
    """The tools to offer once more, alone: those of the one step since the user's message when the page refused every
    call of it with an error the model can correct (#554). A date on another day than the user's, too many decimals, an
    address that is no address or contact: the model gave up, or answered with the error, instead of calling again.
    Any tool, proposals and reads alike, so no value the model wrote is guessed at by code. Once only."""
    newest = max((i for i, m in enumerate(conversation) if m.role == "user"), default=-1)
    if newest < 0:
        return None
    after = conversation[newest + 1 :]
    steps = [m for m in after if m.role == "assistant"]
    calls = [c for m in steps for c in m.tool_calls]
    results = [r for m in after if m.role == "tool" for r in m.tool_results]
    if len(steps) != 1 or not calls or len(results) != len(calls) or not all(_correctable(r.content) for r in results):
        return None
    return frozenset(c.name for c in calls)


def _correctable(content: str) -> bool:
    """A tool result that is the page's refusal of a value the model can give again in another form."""
    try:
        r = json.loads(content)
    except (ValueError, RecursionError):
        return False
    return isinstance(r, dict) and r.get("ok") is False and isinstance(r.get("error"), dict) and r["error"].get("code") == CORRECTABLE


def _only_calls_to(response: ModelResponse, names: set[str]) -> ModelResponse:
    """The answer without calls to tools outside `names`. Dropping a part also drops the provider's replay data,
    so the message is rebuilt from its parts."""
    if all(c.name in names for c in response.tool_calls):
        return response
    parts = [p for p in response.parts if not (isinstance(p, ToolCallPart) and p.name not in names)]
    return response.model_copy(update={"parts": parts, "provider_state": None})


def _without_load_calls(response: ModelResponse) -> ModelResponse:
    """The answer without `load_skill` calls, which only the agent handles. Dropping a part also drops
    the provider's replay data, so the message is rebuilt from its parts."""
    if not any(c.name == LOAD_SKILL for c in response.tool_calls):
        return response
    parts = [p for p in response.parts if not (isinstance(p, ToolCallPart) and p.name == LOAD_SKILL)]
    return response.model_copy(update={"parts": parts, "provider_state": None})


def _answer_format(schema: dict[str, Any]) -> str:
    return (
        "\n\n## Answer format\n"
        "When you have finished (no more tool calls), reply with only a JSON object that matches "
        "this JSON Schema. No other text and no Markdown.\n"
        f"{json.dumps(schema, separators=(',', ':'))}\n"
    )


def _parse(output_type: type[BaseOutput], text: str) -> tuple[BaseOutput | None, str]:
    """The output, or None and a short error that never quotes the model's text.

    Takes the first JSON object in the reply that decodes, so Markdown fences and text before or
    after it don't matter.
    """
    decoder = json.JSONDecoder()
    value: object = None
    error = "no JSON object found"
    start = text.find("{")
    while start != -1:
        try:
            value, _ = decoder.raw_decode(text, start)
            break
        except json.JSONDecodeError as e:
            error = f"invalid JSON ({e.msg})"  # e.msg names the problem, not the text
            start = text.find("{", start + 1)
    else:
        return None, error
    try:
        return output_type.model_validate(value), ""
    except ValidationError as e:
        return None, _describe(e, output_type)


def _describe(error: ValidationError, output_type: type[BaseOutput]) -> str:
    """Field problems named only by the output type's own top-level fields."""
    declared = set(output_type.model_fields)
    problems, unexpected = [], 0
    for err in error.errors(include_input=False, include_url=False):
        if err["type"] == "extra_forbidden":
            unexpected += 1
            continue
        head = err["loc"][0] if err["loc"] else None
        where = head if head in declared else "(nested value)"
        problems.append(f"{where}: {err['msg']}")
    if unexpected:
        problems.append(f"{unexpected} unexpected field(s)")
    return "; ".join(problems[:5])[:300]


#: Stops that end a call without a usable answer and are not warned about elsewhere.
_ODD_STOPS = {
    "refusal": "the model or its provider declined to answer",
    "other": "the model stopped for a reason its provider did not name",
}
_STEP_CHARS = 600  # of one step, for the debug view


def _inner(response: ModelResponse, why: str) -> list[InnerStep]:
    """What happened inside one model call that the reply does not show, whatever the provider: why
    the call was made, the model's reasoning, the provider's own steps, and an odd stop."""
    steps = [InnerStep(kind="note", text=why)] if why else []
    steps += [
        InnerStep(kind="thought", text=p.text[:_STEP_CHARS])
        for p in response.parts
        if isinstance(p, ReasoningPart) and p.text.strip()
    ]
    steps += response.inner
    if response.stop_reason in _ODD_STOPS:
        steps.append(InnerStep(kind="note", text=_ODD_STOPS[response.stop_reason], error=True))
    return steps
