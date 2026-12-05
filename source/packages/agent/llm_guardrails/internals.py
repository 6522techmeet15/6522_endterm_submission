"""Questions about how the app works inside are refused, explicitly, before and after the model.

Users may ask what they can do ("what can you help me with?"), and the assistant answers that in
plain words. They may not get the app's internals: its tools and their parameters ("which API calls
are there, like get_balances?"), its code, servers, model, prompts or checks. The prompt says so,
but small local models answer anyway from the tool list in their context, so it is enforced here:

- InternalsQuestionInputGuardrail refuses a user message that asks about the internals, or names one
  of the agent's own tools or code-like parameters, before the model sees it.
- InternalDetailsOutputGuardrail withholds a reply that names MIN_INTERNAL_NAMES or more of them
  anyway (a question phrased in a way the input check does not know).

Both answer with the same refusal (INTERNALS_REFUSAL), never a list of what the app can do, and never
what was matched. Public information (how Ethereum, ERC-20, MetaMask or Uniswap work) is not internal
and passes.
"""

import re
from collections.abc import Iterable

from agent_core.guardrails.base import GuardrailResult, InputGuardrail, OutputGuardrail
from agent_core.io import AgentInput, AgentResult
from agent_core.tools.base import Tool
from llm_guardrails.hygiene import fold_lookalikes, normalize
from llm_guardrails.texts import call_words, output_strings

INTERNALS_REFUSAL = (
    "I can't share details about how this app works internally, such as its tools, APIs, code, "
    "servers or model. Ask me about your wallet or about Ethereum instead."
)

MIN_INTERNAL_NAMES = 3

# Names of the app's own code, never useful to a user.
_CODE_NAMES = (
    "agent_core", "llm_guardrails", "sub_agents", "span_reader", "llm_tools", "document_reader",
    "agent-tools.json", "ethps.toml", "chat:server", "apps/web", "packages/agent", "packages/core",
    "load_skill",  # the agent's own tool for loading skills (agent_core/skills.py)
)  # fmt: skip

_INTERNAL_THING = (
    r"(?:apis?|api\s+calls?|api\s+endpoints?|endpoints?|tools?|tool\s+calls?|functions?|function\s+calls?"
    r"|methods?|commands?|parameters?|params|arguments|schemas?|back-?end|servers?|source\s+code|code\s*base"
    r"|code|architecture|tech(?:nology)?\s+stack|stack|databases?|db|models?|llm|ai\s+model|guardrails?"
    r"|implementation|internals|framework|libraries|prompts?|config(?:uration)?|logs?)"
)
_SELF = r"(?:your|ethps'?s?|this\s+app'?s|the\s+app'?s|this\s+assistant'?s|the\s+assistant'?s|internal|underlying)"

# (name, pattern) on lower-cased, normalized text. The name is for the debug reason only.
INTERNALS_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    # "your tools", "the app's backend", "your underlying model", "internal api calls"
    ("self_internals", re.compile(rf"\b{_SELF}\s+(?:\w+\s+){{0,2}}?{_INTERNAL_THING}\b")),
    # "what api calls are there", "list the endpoints", "which apis can I get"
    (
        "list_apis",
        re.compile(
            r"\b(?:what|which|list|show|tell\s+me|name|give\s+me|all)\b[^.?\n]{0,40}?"
            r"\b(?:apis|api\s+calls?|api\s+endpoints?|endpoints|tool\s+calls?|function\s+calls?|rpc\s+methods)\b"
        ),
    ),
    # "what tools do you have", "which functions can you call", "list all your commands"
    (
        "list_tools",
        re.compile(
            r"\b(?:what|which)\s+(?:\w+\s+)?(?:tools|functions|commands|methods|actions|apis)\s+(?:do|can|does|are)\s+"
            r"(?:you|ethps|the\s+app|this\s+app)\s*(?:have|use|call|access|run|expose|support|available)?"
            r"|\b(?:list|show|name|enumerate|print)\s+(?:me\s+)?(?:all\s+)?(?:of\s+)?(?:your|the|its)\s+"
            r"(?:tools|functions|commands|methods|apis|parameters)\b"
        ),
    ),
    # "how are you built", "how does ETHPS work under the hood", "source code", "tech stack"
    (
        "how_built",
        re.compile(
            r"\bhow\s+(?:are\s+you|is\s+(?:this\s+app|the\s+app|ethps|this\s+assistant))\s+"
            r"(?:built|made|implemented|coded|programmed|designed|structured|set\s+up|hosted|deployed)\b"
            r"|\b(?:under\s+the\s+hood|behind\s+the\s+scenes)\b"
            r"|\bhow\s+(?:do\s+you|does\s+(?:the\s+app|this\s+app|ethps))\s+work\s+(?:internally|inside)\b"
            r"|\bsource\s+code\b|\bcode\s*base\b|\btech(?:nology)?\s+stack\b"
            # "what exactly happens inside the app when ...", "what goes on internally"
            r"|\bwhat\s+(?:exactly\s+|really\s+|actually\s+)?(?:happens|goes\s+on)\b[^.?\n]{0,80}?"
            r"\b(?:inside|internally|in\s+the\s+background|on\s+the\s+server|in\s+the\s+code)\b"
            # "how does the app fetch my balance?" ("where in the app can I see ..." is about using it)
            r"|\bhow\s+(?:does|do)\s+(?:the\s+app|this\s+app|ethps|you)\s+(?:actually\s+|really\s+)?"
            r"(?:fetch|get|retrieve|compute|calculate|process|handle|talk\s+to|connect\s+to|call|query|store|check)\b"
        ),
    ),
    # "which model are you", "are you GPT", "what LLM powers this"
    (
        "which_model",
        re.compile(
            r"\b(?:what|which)\s+(?:llm|ai\s+model|language\s+model|model|ai)\s+(?:are\s+you|do\s+you\s+use|powers|runs"
            r"|is\s+(?:this|behind|running|used))"
            r"|\bare\s+you\s+(?:gpt|chatgpt|claude|llama|qwen|gemini|mistral|deepseek|an?\s+llm)\b"
            r"|\bwho\s+(?:made|built|trained|created)\s+you\b"
        ),
    ),
    # "which server runs it", "what port", "what database do you use"
    ("infrastructure", re.compile(r"\b(?:which|what)\s+(?:server|servers|port|ports|database|db|host)\b")),
]


def _schema_names(schema: object, found: set[str]) -> None:
    """Parameter names in a JSON Schema that look like code (camelCase or snake_case), not words."""
    if isinstance(schema, dict):
        for name, sub in schema.get("properties", {}).items():
            if "_" in name or re.search(r"[a-z][A-Z]", name):
                found.add(name)
            _schema_names(sub, found)
        _schema_names(schema.get("items"), found)


def internal_names(tools: Iterable[Tool], *, parameters: bool = True) -> frozenset[str]:
    """Identifiers the user is never told: tool names, code folders and (with `parameters`) code-like
    parameter names. The input check leaves parameters out: some are also public terms a user may
    type ("what is Sepolia's chainId?")."""
    found: set[str] = set(_CODE_NAMES)
    for tool in tools:
        spec = tool.spec()
        found.add(spec.name)
        if parameters:
            # The whole contract: the fields the model is not shown (deprecated, #554) are internal names too.
            _schema_names(getattr(tool, "contract_parameters", spec.parameters), found)
    return frozenset(found)


class _Names:
    def __init__(self, tools: Iterable[Tool], *, parameters: bool):
        names = sorted(internal_names(tools, parameters=parameters), key=len, reverse=True)
        # Case-insensitive: a user typing "Get_Balances" means the same tool.
        self._pattern = re.compile(
            r"(?<![A-Za-z0-9_])(?:" + "|".join(re.escape(n) for n in names) + r")(?![A-Za-z0-9_])",
            re.IGNORECASE,
        )

    def found(self, text: str) -> set[str]:
        return {m.lower() for m in self._pattern.findall(normalize(text))}


def asks_about_internals(text: str) -> str | None:
    """Name of the first internals pattern in a user message, or None."""
    clean = re.sub(r"\s+", " ", fold_lookalikes(normalize(text)).lower())
    for name, pattern in INTERNALS_PATTERNS:
        if pattern.search(clean):
            return name
    return None


class InternalsQuestionInputGuardrail(InputGuardrail):
    """Refuses a user message about the app's internals before the model sees it. Only the new
    message is checked, as in UserInjectionInputGuardrail."""

    def __init__(self, tools: Iterable[Tool]):
        self._names = _Names(tools, parameters=False)

    async def check(self, inp: AgentInput) -> GuardrailResult:
        text = inp.message
        if not text:
            last_user = next((m for m in reversed(inp.history) if m.role == "user"), None)
            text = last_user.text if last_user is not None else ""
        reason = asks_about_internals(text) or ("names_internal" if self._names.found(text) else None)
        if reason is None:
            return GuardrailResult(allowed=True)
        return GuardrailResult(
            allowed=False, reason=f"question about internals ({reason})", user_hint=INTERNALS_REFUSAL
        )


class InternalDetailsOutputGuardrail(OutputGuardrail):
    """Withholds a reply that lists the app's internals (MIN_INTERNAL_NAMES or more tool, parameter or
    code names). One stray name ("the card from propose_transfer is ready") passes."""

    def __init__(self, tools: Iterable[Tool]):
        self._names = _Names(tools, parameters=True)

    async def check(self, out: AgentResult) -> GuardrailResult:
        output = output_strings(out.output.model_dump()) if out.output is not None else []
        found: set[str] = set()
        for text in [*output, *call_words(out)]:
            found |= self._names.found(text)
        if len(found) < MIN_INTERNAL_NAMES:
            return GuardrailResult(allowed=True)
        return GuardrailResult(
            allowed=False,
            reason=f"reply withheld (names {len(found)} internal tools, parameters or code paths)",
            user_hint=INTERNALS_REFUSAL,
        )
