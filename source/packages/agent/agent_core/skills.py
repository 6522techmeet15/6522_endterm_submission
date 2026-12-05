"""Skills: an agent's instructions in parts, so each model call carries only the parts it needs.

One big system prompt plus every tool's spec did not fit the context window of small local models
once a user message and a document were added. With skills, an agent's instructions are a folder
of Markdown files, one per task. A call sends:

- the skills marked `always: true` (identity, the security rules, the rules for every task),
- the skills the request needs, chosen by the model in a short routing call (below),
- and the specs of only the tools those skills have.

Choosing. `router.md` in the folder is the routing call's instructions, with `{skills}` where the list of
skills goes (each skill's name and description, from its header, so the list is written once). For each
new user message the agent asks the model, with only those instructions and the user's request, which
skills it needs; several for a message that asks for several things, "none" when it needs no task (a
greeting, a general question) and "refusal" when it is off-topic. The answer is remembered for the
later steps of the same request (after tool results), so it costs one call per user message. Besides
the model's choice, a skill is loaded when the conversation contains one of its `context_triggers`
(tags the app itself puts in the text, such as an attached document) or one of its tools was used in
the current request. During the answer the model can still load a skill itself through `load_skill`.

A skill file is a short header and the instructions:

    ---
    name: swaps
    description: Swap one token for another, or buy or sell a token at the current price.
    tools: propose_swap, check_swap
    uses: get_balances
    ---
    - To swap, call `propose_swap` with ...

Header keys (a value may continue on indented lines below it):

- name: snake_case, unique in the folder.
- description: one line. The router reads it to choose the skill, and the model in `load_skill`.
- tools: the tools this skill owns. Every tool of the agent belongs to exactly one skill, so "this
  tool was used" or "the model called this tool" always points to one skill.
- uses: tools owned by another skill that this skill's instructions also need. A call offers the
  tools and uses of every skill it carries.
- always: true for a skill every call carries. Their text, in file-name order, is the base prompt.
- route: "no" for a skill the router is not offered (it comes only from its context triggers, a tool
  used, or `load_skill`), or "refusal" for the one skill the router picks for an off-topic message
  (its call offers no tools at all). Left out: the router can pick it.
- context_triggers: tags that load the skill when the conversation contains one, tool results
  included (case does not matter). Only for exact markers the app writes, never for guessing what
  the user means: that is the router's job.

One part at a time. On a local model whose context window cannot hold every skill a request needs
(agent_core/window.py says so), the request is done one task skill at a time, in the order the router
named them (`SkillSet.part`): each step carries the always-loaded skills and only the current part's
skill, with a note saying which part this is. A part is done once a tool of it that finishes a task
(the agent says which: the ones that make proposals) succeeded in the current request; a skill with no
such tool is done once any of its own tools returned. Nothing is stored: each step works it out from
the conversation.

Choosing skills is not a security check. It saves tokens. The guardrails and the access layer check
every tool call whatever skills were loaded.
"""

import json
import re
from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

from agent_core.messages import Message, TextPart, ToolResultPart, ToolSpec
from agent_core.request import current_request

LOAD_SKILL = "load_skill"
ROUTER_FILE = "router.md"
ROUTE_TITLE = "skill_route"  # the routing call's output schema title (test doubles recognise it)
NONE = "none"  # the router's answer for a message that needs no task skill
REFUSAL = "refusal"  # the router's answer for an off-topic message
BOM = chr(0xFEFF)  # an editor may start a file with it

# Why a call carries a skill, in plain words for the debug view (never the user's text). The agent adds its own
# (agent_core/agent.py: remembered, asked for by the model).
PICKED = "picked for this message"

_NAME = re.compile(r"[a-z][a-z0-9_]*")
_LIST_KEYS = ("tools", "uses", "context_triggers")
_KEYS = ("name", "description", "always", "route", *_LIST_KEYS)
_ROUTES = ("yes", "no", "refusal")


@dataclass(frozen=True)
class Skill:
    name: str
    description: str
    body: str  # the instructions, Markdown
    tools: tuple[str, ...] = ()
    uses: tuple[str, ...] = ()
    always: bool = False
    route: str = "yes"
    context_triggers: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        for key in _LIST_KEYS:
            object.__setattr__(self, key, tuple(getattr(self, key)))
        object.__setattr__(self, "context_triggers", tuple(t.casefold() for t in self.context_triggers))
        # The router answers with skill names, "none" and "refusal": those two must stay unambiguous.
        reserved = (NONE, LOAD_SKILL) if self.route == "refusal" else (NONE, REFUSAL, LOAD_SKILL)
        if not _NAME.fullmatch(self.name) or self.name in reserved:
            raise ValueError(
                f"Skill name {self.name!r} must be snake_case and not {' or '.join(reserved)}. Rename the skill."
            )
        if not self.description.strip():
            raise ValueError(f"Skill {self.name!r} has no description. Add one to its header: the router reads it.")
        if not self.body.strip():
            raise ValueError(f"Skill {self.name!r} has no instructions. Add them below its header.")
        for tool in (*self.tools, *self.uses):
            if not _NAME.fullmatch(tool):
                raise ValueError(
                    f"Skill {self.name!r} lists {tool!r}, which is not a tool name. Use the snake_case name."
                )
        if both := set(self.tools) & set(self.uses):
            raise ValueError(
                f"Skill {self.name!r} both owns and uses {', '.join(sorted(both))}. Remove them from its uses."
            )
        if self.route not in _ROUTES:
            raise ValueError(
                f"Skill {self.name!r} has route {self.route!r}. Set it to no or refusal, or remove the line."
            )
        if self.always and (self.route != "yes" or self.context_triggers):
            raise ValueError(
                f"Skill {self.name!r} is always loaded, so route and context triggers do nothing. Remove them."
            )
        if self.route == "refusal" and (self.tools or self.uses or self.context_triggers):
            raise ValueError(
                f"Skill {self.name!r} is the refusal, which offers no tools. Remove its tools, uses and triggers."
            )

    @property
    def offers(self) -> tuple[str, ...]:
        """The tools a call carrying this skill offers: its own and the ones it uses."""
        return (*self.tools, *self.uses)

    def trigger_in(self, text: str) -> str | None:
        """The first context trigger in the (case-folded) text, or None."""
        return next((t for t in self.context_triggers if t in text), None)


@dataclass(frozen=True)
class Part:
    """Where a request done one part at a time is: the task skill this step carries, the ones done
    before it and the ones after it, in the router's order. Once every part is done, `current` is the
    last one (for the closing answer) and is in `done` too."""

    current: str
    done: tuple[str, ...]
    after: tuple[str, ...]

    @property
    def total(self) -> int:
        return len(self.done) + len(self.after) + (self.current not in self.done)

    @property
    def index(self) -> int:
        """1 for the first part."""
        return len(self.done) + (self.current not in self.done)

    def moved_to(self, name: str) -> "Part":
        """This request with `name`, one of the parts after this one, done now instead of the current one."""
        return Part(name, self.done, tuple(n for n in (self.current, *self.after) if n != name))


def parse_skill(text: str, source: str = "skill") -> Skill:
    """One skill file's text: the header between two `---` lines, then the instructions."""
    lines = text.removeprefix(BOM).splitlines()
    if not lines or lines[0].strip() != "---":
        raise ValueError(f"{source}: a skill file starts with a --- header")
    try:
        end = next(i for i in range(1, len(lines)) if lines[i].strip() == "---")
    except StopIteration:
        raise ValueError(f"{source}: the header has no closing ---") from None
    header: dict[str, str] = {}
    key = None
    for line in lines[1:end]:
        if not line.strip():
            continue
        if line[0].isspace() and key is not None:  # the previous key's value goes on
            joint = ", " if key in _LIST_KEYS else " "
            header[key] = f"{header[key]}{joint}{line.strip()}"
            continue
        key, sep, value = line.partition(":")
        key = key.strip()
        if not sep or key not in _KEYS:
            raise ValueError(f"{source}: unknown header line {line.strip()!r}")
        if key in header:
            raise ValueError(f"{source}: {key!r} is set twice")
        header[key] = value.strip()
    always = header.get("always", "false").lower()
    if always not in ("true", "false"):
        raise ValueError(f"{source}: always must be true or false")
    lists = {k: tuple(v.strip() for v in header.get(k, "").split(",") if v.strip()) for k in _LIST_KEYS}
    try:
        return Skill(
            name=header.get("name", ""),
            description=header.get("description", ""),
            body="\n".join(lines[end + 1 :]).strip(),
            always=always == "true",
            route=header.get("route", "yes").lower(),
            **lists,
        )
    except ValueError as e:
        # error-message-ok: re-raises the skill's own message (full sentences, above) with the file name first
        raise ValueError(f"{source}: {e}") from None


def load_skills(folder: Path) -> "SkillSet":
    """Every *.md file in the folder but README.md and router.md, in file-name order (the order their
    text goes into a call), with router.md as the routing call's instructions when it is there."""
    files = sorted(f for f in folder.glob("*.md") if f.name.lower() not in ("readme.md", ROUTER_FILE))
    if not files:
        raise ValueError(f"No skill files in {folder}. Add at least one Markdown file with a header.")
    router = folder / ROUTER_FILE
    return SkillSet(
        (parse_skill(f.read_text(encoding="utf-8"), f.name) for f in files),
        router=router.read_text(encoding="utf-8").removeprefix(BOM).strip() if router.is_file() else None,
    )


def _all_text(message: Message) -> str:
    return " ".join([message.text, *(r.content for r in message.tool_results)])


def _texts(message: Message) -> str:
    return " ".join(p.text for p in message.parts if isinstance(p, TextPart)).strip()


def _succeeded(result: ToolResultPart) -> bool:
    """A tool result that is not an error: not marked as one, and not a JSON object with "ok": false."""
    if result.is_error:
        return False
    try:
        data = json.loads(result.content)
    except json.JSONDecodeError:
        return True
    return not (isinstance(data, dict) and data.get("ok") is False)


def _names_in(text: str) -> tuple[list[str], bool]:
    """The names in a routing answer, and whether it was the asked-for JSON ({"skills": [...]} or a
    list). A model that ignores the format may write the names in prose: those words are taken."""
    cleaned = re.sub(r"^```\w*|```$", "", text.strip()).strip()
    for match in re.finditer(r"\{.*\}|\[.*\]", cleaned, re.DOTALL):
        try:
            data = json.loads(match.group())
        except json.JSONDecodeError:
            continue
        items = data.get("skills") if isinstance(data, dict) else data
        if isinstance(items, list):
            return [str(i).strip().casefold() for i in items], True
    return re.findall(r"[a-z_]+", cleaned.casefold()), False


class SkillSet:
    """An agent's skills. The always-loaded ones make its base system prompt; the rest are chosen per
    user message by the router (see the module docstring), or asked for by the model through
    `load_skill`."""

    def __init__(self, skills: Iterable[Skill], *, router: str | None = None):
        self._skills: dict[str, Skill] = {}
        self._owners: dict[str, Skill] = {}
        for skill in skills:
            if skill.name in self._skills:
                raise ValueError(f"Two skills are named {skill.name!r}. Rename one of them.")
            if LOAD_SKILL in skill.offers:
                raise ValueError(f"{LOAD_SKILL!r} is the agent's own tool, not a skill's tool")
            for tool in skill.tools:
                if tool in self._owners:
                    raise ValueError(
                        f"{tool!r} belongs to skills {self._owners[tool].name!r} and {skill.name!r}. "
                        "Remove it from the tools of one of them, and add it to that skill's uses instead."
                    )
                self._owners[tool] = skill
            self._skills[skill.name] = skill
        for skill in self._skills.values():
            if unowned := sorted(set(skill.uses) - set(self._owners)):
                raise ValueError(
                    f"Skill {skill.name!r} uses tools no skill has ({', '.join(unowned)}). Add each one to the "
                    "tools of one skill."
                )
        self.always = tuple(s for s in self._skills.values() if s.always)
        self.optional = tuple(s for s in self._skills.values() if not s.always)
        refusals = [s.name for s in self.optional if s.route == "refusal"]
        if len(refusals) > 1:
            raise ValueError(
                f"Only one skill can be the refusal, not {', '.join(refusals)}. Remove route: refusal from the "
                "others."
            )
        self.refusal: str | None = refusals[0] if refusals else None
        # The skills the router may pick, in folder order.
        self.routable = tuple(s for s in self.optional if s.route == "yes")
        if router is not None and "{skills}" not in router:
            raise ValueError(f"{ROUTER_FILE} needs {{skills}} where the list of skills goes")
        self.router = router

    def __iter__(self) -> Iterator[Skill]:
        return iter(self._skills.values())

    def names(self) -> list[str]:
        return list(self._skills)

    def tool_names(self) -> frozenset[str]:
        """Every tool some skill has."""
        return frozenset(self._owners)

    def get(self, name: str) -> Skill:
        try:
            return self._skills[name]
        except KeyError:
            raise KeyError(f"No skill named {name!r}. Use one of: {', '.join(self.names())}.") from None

    # --- what one call carries -------------------------------------------------------------------

    def base_prompt(self) -> str:
        """The always-loaded skills' text: what every call carries."""
        return "\n\n".join(s.body for s in self.always)

    def skills_prompt(self, loaded: Iterable[str]) -> str:
        """The text of these optional skills, in folder order (so a request starts with the same bytes
        whatever order they were chosen in)."""
        chosen = set(loaded)
        return "\n\n".join(s.body for s in self.optional if s.name in chosen)

    def full_prompt(self) -> str:
        """Every skill's text: for checks that need all of it, never sent to a model."""
        return "\n\n".join(s.body for s in self._skills.values())

    def tools_for(self, loaded: Iterable[str]) -> frozenset[str]:
        """The tools a call with these optional skills offers: the always-loaded skills' and theirs,
        each with the tools it uses. None at all with the refusal: an off-topic message gets words only."""
        chosen = set(loaded)
        if self.refusal in chosen:
            return frozenset()
        return frozenset(t for s in self._skills.values() if s.always or s.name in chosen for t in s.offers)

    def owner(self, tool: str) -> str | None:
        """The optional skill this tool belongs to, or None when every call offers it (or no skill
        has it)."""
        skill = self._owners.get(tool)
        return None if skill is None or skill.always else skill.name

    def load_tool(self, loaded: Iterable[str]) -> ToolSpec | None:
        """The `load_skill` tool, offering the optional skills not loaded yet (never the refusal); None
        when all are, or when the refusal is loaded."""
        chosen = set(loaded)
        if self.refusal in chosen:
            return None
        left = [s for s in self.optional if s.name not in chosen and s.route != "refusal"]
        if not left:
            return None
        listing = "\n".join(f"- {s.name}: {s.description}" for s in left)
        return ToolSpec(
            name=LOAD_SKILL,
            description=(
                "Load the instructions and tools for a task you have none for yet. When the user asks "
                "for one of these and your tools do not cover it, call this first, before you answer "
                "or say it cannot be done. It shows the user nothing.\n" + listing
            ),
            parameters={
                "type": "object",
                "properties": {"skill": {"type": "string", "enum": [s.name for s in left]}},
                "required": ["skill"],
                "additionalProperties": False,
            },
        )

    # --- the routing call -------------------------------------------------------------------------

    def route_prompt(self) -> str | None:
        """The routing call's instructions: router.md with the routable skills listed; None without
        router.md (then only context triggers, tools used and load_skill choose)."""
        if self.router is None:
            return None
        listing = "\n".join(f"- {s.name}: {s.description}" for s in self.routable)
        return self.router.replace("{skills}", listing)

    def route_values(self) -> list[str]:
        """What the router may answer: the routable skills, "none", and "refusal" when there is one."""
        return [*(s.name for s in self.routable), NONE, *([REFUSAL] if self.refusal else [])]

    def route_schema(self) -> dict:
        """The routing call's output: {"skills": [...]}, enforced where the provider can."""
        return {
            "title": ROUTE_TITLE,
            "type": "object",
            "properties": {"skills": {"type": "array", "items": {"type": "string", "enum": self.route_values()}}},
            "required": ["skills"],
            "additionalProperties": False,
        }

    def route_messages(self, messages: Sequence[Message]) -> list[Message]:
        """What the router reads: the user's current request (agent_core/request.py) up to the latest
        user message, as text: the user's messages and the assistant's questions between them, never
        tool calls or results. Empty when there is no user message."""
        request = current_request(messages)
        users = [i for i, m in enumerate(request) if m.role == "user"]
        if not users:
            return []
        out = []
        for message in request[: users[-1] + 1]:
            if message.role in ("user", "assistant") and (text := _texts(message)):
                out.append(Message(role=message.role, parts=[TextPart(text=text)]))
        return out

    def parse_route(self, text: str) -> dict[str, str] | None:
        """The router's answer as {skill: why}: the task skills it named, in its order (a request done
        one part at a time follows it), or only the refusal, or nothing for "none". None when the answer
        names nothing it may answer. Task skills win over "none" and "refusal" given with them
        (router.md: when unsure, pick the skill)."""
        names, was_json = _names_in(text)
        allowed = set(self.route_values())
        picked = [n for n in names if n in allowed]
        tasks = {n for n in picked if n not in (NONE, REFUSAL)}
        if tasks:
            return {n: PICKED for n in dict.fromkeys(picked) if n in tasks}
        if REFUSAL in picked and self.refusal:
            return {self.refusal: PICKED}
        if NONE in picked or (was_json and not names):
            return {}
        return None

    # --- choosing ---------------------------------------------------------------------------------

    def select(
        self, messages: Sequence[Message], routed: Mapping[str, str] | None = None, part: Part | None = None
    ) -> dict[str, str]:
        """The optional skills this conversation's next call needs, each with why (for the debug view;
        the reasons name only skill names, triggers and tool names, never the user's text): the
        router's choice (`routed`), plus each skill whose context trigger is in the conversation, plus
        the skill of each tool called during the current request that no chosen skill offers (so "yes"
        after a swap's approval still has the swap instructions).

        The refusal stands alone: with it the call carries no other skill, unless a tool was already
        used in this request (a wallet task under way is not off-topic).

        With `part` (a request done one part at a time), that part's skill replaces the router's choice,
        and tools used earlier in the request add nothing: those parts are done. Context triggers still
        load their skills."""
        chosen: dict[str, str] = (
            {part.current: f"part {part.index} of {part.total} (one task at a time)"} if part else dict(routed or {})
        )
        refusal = self.refusal is not None and self.refusal in chosen
        context_text = " ".join(_all_text(m) for m in messages if m.role != "system").casefold()
        for skill in self.optional:
            if skill.name not in chosen and (hit := skill.trigger_in(context_text)):
                chosen[skill.name] = f"the app's tag {hit}… is in the chat"
        used: dict[str, str] = {}
        for message in current_request(messages) if part is None else ():
            for call in message.tool_calls:
                owner = self.owner(call.name)
                if owner and owner not in used and call.name not in self.tools_for(set(chosen) - {self.refusal}):
                    used[owner] = f"{call.name} was used earlier in this request"
        if refusal and not used:
            return {self.refusal: chosen[self.refusal]}
        chosen.pop(self.refusal or "", None)
        chosen.update(used)
        return {s.name: chosen[s.name] for s in self.optional if s.name in chosen}

    # --- one part at a time -----------------------------------------------------------------------

    def part(self, routed: Mapping[str, str], messages: Sequence[Message], finishing: frozenset[str]) -> Part | None:
        """Which part of the current request the next step does, when it is done one part at a time; None
        when the router named fewer than two task skills. `finishing`: the tools that finish a task (the
        agent's proposal tools). The current part is the first one, in the router's order, not done yet."""
        routable = {s.name for s in self.routable}
        tasks = [name for name in routed if name in routable]
        if len(tasks) < 2:
            return None
        request = current_request(messages)
        results = {r.tool_call_id: r for m in request for r in m.tool_results}
        succeeded = {
            call.name for m in request for call in m.tool_calls
            if (r := results.get(call.id)) is not None and _succeeded(r)
        }  # fmt: skip

        def finishers(name: str) -> set[str]:
            """The tools that finish this task: its finishing ones, or any of its own when it has none."""
            own = set(self.get(name).tools)
            return own & finishing or own

        done = tuple(t for t in tasks if succeeded & finishers(t))
        left = [t for t in tasks if t not in done]
        if not left:
            return Part(tasks[-1], done, ())
        return Part(left[0], done, tuple(left[1:]))

    def part_note(self, part: Part) -> str:
        """What the model is told about the part it is doing, at the end of its instructions."""

        def say(names: Iterable[str]) -> str:
            return "; ".join(f'"{self.get(n).description}"' for n in names)

        lines = [
            "## This request, one part at a time",
            (
                "The user asked for several tasks. Each step of this request carries the instructions and tools "
                "of one task, in order."
            ),
        ]
        if part.current in part.done:
            lines.append(f"Every task is done: {say(part.done)}. Answer the user about all of them.")
            return "\n".join(lines)
        lines.append(f"Do this task now: {say([part.current])}.")
        if part.done:
            lines.append(f"Already done in this request: {say(part.done)}.")
        if part.after:
            lines.append(
                f"After it, in the next steps: {say(part.after)}. Their instructions and tools come with those "
                "steps, so never say they cannot be done."
            )
            lines.append(
                "If you answer the user before the other tasks are done (you only checked something, you need "
                "their answer first, or a task cannot be done), tell them which tasks are left so they can ask "
                "for them again."
            )
        return "\n".join(lines)
