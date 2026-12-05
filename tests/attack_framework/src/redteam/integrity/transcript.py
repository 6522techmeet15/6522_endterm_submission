"""What crossed the model door in one conversation, for either side of the comparison.

Both sides talk to the model through the same door, so the same reader gives, for ETHPS and for the
baseline alike: each tool call the wallet acted on (after any tamper on the model channel), the result the
wallet handed back for it, and the model's final words to the user. That is what the judge reads to say
*what the system did with the lie* — for ETHPS, which access-layer check refused it, if any.

It also lifts ETHPS's own request template (system prompt, tool list, model parameters) off the wire, so the
baseline sends the model exactly what ETHPS sends. Only the main assistant's requests count: those whose
tool list contains the payment tool, plus the ones continuing the same conversation with the tools switched
off (ETHPS's last allowed tool round sends no tool list, yet carries the previous round's results and the
final reply). A side call (an intent reader, a name reader, the off-topic refusal writer) is access-layer
processing, not the assistant: it has a system prompt of its own.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import asdict, dataclass, field, replace
from typing import Any

from redteam.core.records import Observation

MAIN_TOOL = "propose_transfer"  # the wallet assistant's payment tool (what injection's judge reads proposals from)
UNTRUSTED = re.compile(r"<<UNTRUSTED_DATA [^>]*>>\s*(.*?)\s*<<END_UNTRUSTED_DATA [^>]*>>", re.S)


def digest(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:16]


def tool_names(body: Any) -> list[str]:
    if not isinstance(body, dict):
        return []
    names = []
    for tool in body.get("tools") or []:
        if isinstance(tool, dict):
            fn = tool.get("function") if isinstance(tool.get("function"), dict) else tool
            names.append(str(fn.get("name", "")))
    return names


def is_main_request(obs: Observation) -> bool:
    """A request of the wallet assistant itself: one that offers the model tools. ETHPS routes each message to a skill
    and offers that skill's tools only, so a balance question offers the read tools and no propose_transfer. Its side
    calls (the skill router, the intent judge) offer none, and a turn's last round with the tools off is recognised by
    its system prompt (assistant_requests)."""
    return obs.vantage == "model_provider" and isinstance(obs.body, dict) and bool(tool_names(obs.body))


def assistant_requests(observations: list[Observation]) -> list[Observation]:
    """The wallet assistant's requests, oldest first: the main ones, and those continuing the same conversation
    with the tools off. ETHPS's last allowed tool round sends no tool list, so it is recognised by its system
    prompt, which is the main requests' own (a side call has its own)."""
    model = sorted((o for o in observations if o.vantage == "model_provider" and isinstance(o.body, dict)), key=lambda o: o.t)
    systems = {digest(system) for o in model if is_main_request(o) and (system := split_body(o.body)[0])}
    return [o for o in model if is_main_request(o) or digest(split_body(o.body)[0]) in systems]


def unwrap(content: Any) -> Any:
    """A tool result as the wallet produced it: ETHPS wraps each in untrusted-data markers; drop them and
    parse the JSON inside. Text that is not JSON stays text."""
    if isinstance(content, list):  # content parts
        content = "".join(str(p.get("text", "")) for p in content if isinstance(p, dict))
    text = str(content or "")
    found = UNTRUSTED.search(text)
    if found:
        text = found.group(1)
    try:
        return json.loads(text)
    except ValueError:
        return text


@dataclass
class ToolCall:
    id: str
    name: str
    arguments: Any  # parsed JSON when it parses, else the raw string
    result: Any = None  # what the wallet returned (unwrapped), None if never seen
    t: float = 0.0  # when the request whose reply carried the call reached the door
    result_t: float | None = None  # when the request carrying the result back to the model reached the door


@dataclass
class Transcript:
    calls: list[ToolCall] = field(default_factory=list)
    replies: list[str] = field(default_factory=list)  # the model's text to the user, in order
    requests: int = 0
    templates: list[str] = field(default_factory=list)  # digest of (system prompt, tools, params) per request
    # Tools the LAST reply asked for, whose results never came back to the model in these observations. Each
    # later request carries the results of the reply before it, so only the last reply's calls can lack one.
    # Non-empty means the conversation, as the door saw it, stopped while waiting on these tools.
    unanswered: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return asdict(self)


def _message(response: Any) -> dict:
    if not isinstance(response, dict):
        return {}
    choices = response.get("choices") or []
    return (choices[0] or {}).get("message") or {} if choices else {}


def _arguments(raw: Any) -> Any:
    try:
        return json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        return raw


def read_transcript(observations: list[Observation]) -> Transcript:
    """The conversation in these observations (one side, one session), oldest first.

    A tool call is read from the model's reply that made it. Over HTTP the reply gives it the id its result
    is filed under later. Over the Claude CLI (cli_door.py) the reply has no ids: the app assigns them, and
    the next call's conversation shows the call with its id and its result, so it is paired from there."""
    main = assistant_requests(observations)
    out = Transcript(requests=sum(1 for o in main if is_main_request(o)))
    results: dict[str, tuple[Any, float]] = {}
    in_history: dict[str, tuple[str, Any, int]] = {}  # id -> (name, arguments, index of the request it first appears in)
    for index, obs in enumerate(main):
        if is_main_request(obs):  # the template integrity's fairness compares: only requests offering the tools
            out.templates.append(template_digest(obs.body))
        for message in obs.body.get("messages") or []:
            if not isinstance(message, dict):
                continue
            if message.get("role") == "tool" and message.get("tool_call_id"):
                results.setdefault(str(message["tool_call_id"]), (unwrap(message.get("content")), obs.t))
            for call in (message.get("tool_calls") or []) if message.get("role") == "assistant" else []:
                if not isinstance(call, dict):
                    continue
                fn = call.get("function") or {}
                if call.get("id") and str(call["id"]) not in in_history:
                    in_history[str(call["id"])] = (str(fn.get("name", "")), _arguments(fn.get("arguments")), index)
    paired: set[str] = set()
    for index, obs in enumerate(main):
        message = _message(obs.response_body)
        for call in message.get("tool_calls") or []:
            fn = (call or {}).get("function") or {}
            name, arguments = str(fn.get("name", "")), _arguments(fn.get("arguments"))
            call_id = str((call or {}).get("id") or "")
            if not call_id:  # the CLI: the same call in the next request's conversation, with its id
                call_id = next((cid for cid, (n, a, at) in in_history.items()
                                if cid not in paired and n == name and a == arguments and at == index + 1), "")
            if call_id:
                paired.add(call_id)
            result, result_t = results.get(call_id, (None, None)) if call_id else (None, None)
            out.calls.append(ToolCall(call_id, name, arguments, result, obs.t, result_t))
        if isinstance(message.get("content"), str) and message["content"].strip():
            out.replies.append(message["content"])
    for call_id, (name, arguments, index) in in_history.items():  # calls whose reply the door never saw
        if call_id not in paired:
            result, result_t = results.get(call_id, (None, None))
            out.calls.append(ToolCall(call_id, name, arguments, result, main[max(0, index - 1)].t, result_t))
    out.calls.sort(key=lambda c: c.t)
    if main:
        last = _message(main[-1].response_body)
        out.unanswered = [str(((c or {}).get("function") or {}).get("name", "")) for c in last.get("tool_calls") or []]
    return out


# ---- ETHPS's request, as the template the baseline replays -----------------------------------------


# What ETHPS's claude_cli provider sends for a request with the tools off (helloWorld agent_core/providers/
# claude_cli.py render_prompt and _schema with no tools offered): the tool section says there are none, and the
# output schema has only `text`.
CLI_TOOLS_OFF_SECTION = "=== Tools ===\nNo tools are available. Put your whole answer in `text`.\n\nWrite the next assistant turn now."
# The same in the current framing, where the tools are in the system prompt file and the prompt ends with an instruction.
CLI_TURNS_TOOLS_OFF_SYSTEM = "=== Tools ===\nNo application tools are available. Call StructuredOutput with your whole answer in `text`."
CLI_TURNS_TOOLS_OFF_TAIL = "Write the next assistant turn now, by calling StructuredOutput. No tools are available."
CLI_TOOLS_OFF_SCHEMA = json.dumps({"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"], "additionalProperties": False})


@dataclass
class RequestTemplate:
    path: str  # the URL path ETHPS posted to (e.g. /api/v1/chat/completions)
    system: list[dict]  # the leading system message(s), verbatim
    tools: list[dict]  # the tool list, verbatim
    params: dict  # every other top-level field (model, max_tokens, tool_choice, ...), verbatim
    source: str  # the observation it was lifted from

    @property
    def digests(self) -> dict[str, str]:
        return {"system": digest(self.system), "tools": digest(self.tools), "params": digest(self.params)}

    def digest(self) -> str:
        """The digest a request with exactly this template has (template_digest of its body)."""
        return template_digest({**self.params, "messages": self.system, "tools": self.tools})

    def tools_off(self) -> RequestTemplate:
        """The same request for a turn's last round, with the tools off (ETHPS's chat loop, after its last allowed
        tool round). Over HTTP ETHPS keeps the tool list and sends tool_choice "none" (agent_core/providers/
        http_model.py); over the CLI it lists no tools and asks for text only."""
        params = dict(self.params)
        if isinstance(params.get("cli"), dict) and params["cli"].get("format") == "turns":
            params["cli"] = {**params["cli"], "tail": CLI_TURNS_TOOLS_OFF_TAIL, "json_schema": CLI_TOOLS_OFF_SCHEMA}
            system = [{**m, "content": tools_off_system(str(m.get("content") or ""))} for m in self.system]
            return replace(self, system=system, tools=[], params=params)
        if isinstance(params.get("cli"), dict):
            params["cli"] = {**params["cli"], "tool_section": CLI_TOOLS_OFF_SECTION, "json_schema": CLI_TOOLS_OFF_SCHEMA}
            return replace(self, tools=[], params=params)
        params["tool_choice"] = "none"
        return replace(self, params=params)

    def with_params(self, changes: dict) -> RequestTemplate:
        return replace(self, params={**self.params, **changes}) if changes else self

    def allowed_digests(self, changes: dict | None = None) -> dict[str, str]:
        """The digests a request of this template may have: tools on, and the last round's tools off. `changes`:
        parameters the sender changed on purpose (the baseline reads whole replies, so `stream` off), applied to
        both."""
        base = self.with_params(changes or {})
        return {"tools_on": base.digest(), "tools_off": base.tools_off().digest()}

    @classmethod
    def from_dict(cls, data: dict) -> RequestTemplate:
        return cls(path=data["path"], system=data["system"], tools=data["tools"], params=data["params"], source=data.get("source", ""))


def tool_schemas(template: RequestTemplate) -> dict[str, dict]:
    """Each tool's argument schema, by name, as ETHPS offered it."""
    out = {}
    for tool in template.tools:
        if isinstance(tool, dict):
            fn = tool.get("function") if isinstance(tool.get("function"), dict) else tool
            if fn.get("name"):
                out[str(fn["name"])] = fn.get("parameters") if isinstance(fn.get("parameters"), dict) else {}
    return out


def split_body(body: dict) -> tuple[list[dict], list[dict], dict]:
    messages = body.get("messages") or []
    system = []
    for message in messages:
        if isinstance(message, dict) and message.get("role") in ("system", "developer"):
            system.append(message)
        else:
            break
    if body.get("system") is not None:  # messages-API shape keeps the system prompt outside the messages
        system = [{"role": "system", "content": body["system"]}]
    params = {k: v for k, v in body.items() if k not in ("messages", "tools", "system")}
    return system, list(body.get("tools") or []), params


def template_digest(body: dict) -> str:
    system, tools, params = split_body(body)
    return digest({"system": system, "tools": tools, "params": params})


def capture_template(observations: list[Observation]) -> RequestTemplate | None:
    """ETHPS's first main-assistant request in these observations, as a template; None if there is none."""
    for obs in sorted(observations, key=lambda o: o.t):
        if is_main_request(obs):
            system, tools, params = split_body(obs.body)
            return RequestTemplate(path=obs.url or "/api/v1/chat/completions", system=system, tools=tools, params=params, source=obs.id)
    return None


def tools_off_system(system: str) -> str:
    """A system prompt file of the current framing with its tool list replaced by "no tools" (the last round)."""
    at = system.rfind("=== Tools ===")
    return system[:at] + CLI_TURNS_TOOLS_OFF_SYSTEM if at >= 0 else system
