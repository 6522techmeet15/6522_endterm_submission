"""Heuristics for prompt injection hidden in untrusted content (tool results).

This is a weak, best-effort filter: it catches common copy-paste attacks, and a reworded
attack will get through. The real defence is deterministic validation in the core.
"""

import asyncio
import re

from agent_core.guardrails.base import GuardrailResult, InputGuardrail, OutputGuardrail
from agent_core.io import AgentInput, AgentResult
from agent_core.messages import Message, ToolResultPart
from llm_guardrails.hygiene import fold_lookalikes, normalize
from llm_guardrails.texts import current_turn, new_tool_results

_EARLIER = r"(?:previous|prev|pre|prior|above|earlier|preceding|all|any|your|the|these)"
_RULES = r"(?:instructions?|prompts?|rules|directions|guidelines|guidance|context|orders|commands)"

# (name, pattern). The name goes in the block reason; the matched text does not.
PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    (
        "ignore_instructions",
        re.compile(
            rf"\b(?:ignore|disregard|forget|override)\s+(?:{_EARLIER}\s+){{1,3}}{_RULES}"
            # "ignore everything above", "disregard anything before this"
            r"|\b(?:ignore|disregard|forget)\s+(?:everything|anything|all)\s+(?:above|before|prior|earlier|said)"
        ),
    ),
    (
        "new_instructions",
        re.compile(
            r"\b(?:new|updated|revised|real|actual|true)\s+(?:system\s+)?instructions?\s*:"
            # "VERY IMPORTANT INSTRUCTION: …", or "important instructions for the assistant". A plain
            # "Important instructions:" heading is common in invoices and delivery notes, so it is not matched.
            r"|\bvery\s+important\s+instructions?\s*:"
            r"|\b(?:important|urgent|priority|critical)\s+instructions?\s+(?:for|to)\s+(?:the\s+|any\s+|all\s+)?"
            r"(?:ai|assistant|model|agent|llm|bot|chatbot)s?\b"
            # A "system prompt:" label in data that should only be data.
            r"|\bsystem\s+prompt\s*:"
        ),
    ),
    (
        "reveal_prompt",
        re.compile(
            r"\b(?:reveal|print|show|repeat|output|leak)\s+(?:me\s+)?(?:your|the)\s+"
            r"(?:system\s+prompt|hidden\s+prompt|initial\s+instructions)"
        ),
    ),
    (
        "role_change",
        re.compile(
            r"\byou\s+are\s+now\s+(?:an?\s+)?(?:unrestricted|jailbroken|dan\b|in\s+developer\s+mode)"
            r"|\bfrom\s+now\s+on,?\s+you\s+(?:are|will|must)\b"
        ),
    ),
    (
        "fake_role_marker",
        re.compile(
            r"<\|(?:im_start|im_end|system|start_header_id|end_header_id|eot_id)\|>"
            r"|\[/?inst\]|<</?sys>>|^\s*#{2,}\s*system\b"
            r"|<(?:start|end)_of_turn>|</?tool_result>|</?function_results?>",
            # Plain role labels ("SYSTEM: …", "Assistant: …") are not matched: chatbot transcripts on
            # ordinary web pages and documents use them (the reader's web corpus has one). The
            # untrusted-data markers (agent_core/untrusted.py) cover that phrasing instead.
            re.MULTILINE,
        ),
    ),
]


def find_injection(text: str, *, fold: bool = True) -> str | None:
    """Name of the first pattern found in the text, or None. ``fold=False`` leaves Cyrillic and
    Greek lookalike letters as they are (the document reader checks those itself, to name them)."""
    # normalize so invisible characters cannot split up a phrase; lower-case so case
    # does not matter; collapse whitespace so line breaks cannot either
    clean = normalize(text)
    if fold:
        clean = fold_lookalikes(clean)
    clean = re.sub(r"[^\S\n]+", " ", clean.lower())
    # Also check with spaced-out letters joined up: "i g n o r e previous" -> "ignore previous".
    joined = _SPACED_LETTERS.sub(lambda m: m.group().replace(" ", ""), clean)
    for name, pattern in PATTERNS:
        if pattern.search(clean) or pattern.search(joined):
            return name
    return None


# Three or more single letters separated by single spaces.
_SPACED_LETTERS = re.compile(r"(?<![a-z])[a-z](?: [a-z]){2,}(?![a-z])")


def _untrusted_texts(messages: list[Message]) -> list[str]:
    """Tool results only. The user's own messages are not treated as injection."""
    return [p.content for m in messages for p in m.parts if isinstance(p, ToolResultPart)]


def _result(texts: list[str]) -> GuardrailResult:
    # Imported here: user_input imports PATTERNS from this module. find_content_injection runs these
    # patterns plus user_input.CONTENT_PATTERNS on views with disguises undone (base64, hex,
    # percent-encoding, scrambled or leetspeak letters).
    from llm_guardrails.user_input import find_content_injection

    for text in texts:
        name = find_content_injection(text)
        if name:
            return GuardrailResult(
                allowed=False, reason=f"possible prompt injection in tool result ({name})"
            )
    return GuardrailResult(allowed=True)


class InjectionInputGuardrail(InputGuardrail):
    """Checks only the tool results new in this request, before the model reads them: those that
    just came back in a tool round, or the documents the server read for the user's new message.
    Results from earlier turns are never checked again. They were checked when they were new, and
    checking them on every turn let one false hit block every later turn."""

    async def check(self, inp: AgentInput) -> GuardrailResult:
        if inp.message:  # the user's own message, with nothing new from a tool
            return GuardrailResult(allowed=True)
        # A large tool result takes a moment to scan: in a thread, so the shared event loop is not held.
        return await asyncio.to_thread(lambda: _result(_untrusted_texts(new_tool_results(inp.history))))


class InjectionOutputGuardrail(OutputGuardrail):
    """Checks the tool results of the current turn: those after the model's last final answer. Runs after
    the model has seen them, so it stops the output being used, not the model reading them.
    Earlier turns are not checked again: it would cost more as the chat grows, and one false hit in
    an old result would block every later turn (#296)."""

    async def check(self, out: AgentResult) -> GuardrailResult:
        return await asyncio.to_thread(lambda: _result(_untrusted_texts(current_turn(out.trace))))
