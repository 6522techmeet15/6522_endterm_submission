"""Tool calls and tool results a model wrote as plain text instead of using the tools API.

Small local models do this (seen live with qwen3:8b through Ollama): a reply that is only a JSON object
naming a tool, `{"name": "list_permissions", "arguments": {}}`, or a result the model made up,
`<error>{"code": 400, "message": "No recent activity found"}`. Neither is an answer: the page would show
raw JSON, and a made-up result is invented wallet data. The provider reads a well-formed call as the
call it names (providers/http_model.py recover_text_tool_calls); for anything else the agent asks the
model once more, and the reply check withholds what is still left (llm_guardrails/reply_checks.py).
"""

import json
import re
from typing import Any

# The reply opens with a tag of a tool-calling format, or one standing for a result.
_TAG = re.compile(
    r"^<\s*(?:tool_calls?|tool_response|tool_results?|function_calls?|function_results?|error|result|output)\b",
    re.IGNORECASE,
)
_FENCE = re.compile(r"^```[a-z]*\s*(.*?)\s*```$", re.DOTALL | re.IGNORECASE)
_CALL_KEYS = frozenset({"arguments", "parameters", "args", "input"})


def whole_json(text: str) -> list[Any] | None:
    """The JSON values the whole text consists of (one, or several in a row, optionally in one ``` fence),
    or None when anything else is in it."""
    text = text.strip()
    if fenced := _FENCE.match(text):
        text = fenced.group(1)
    if not text or text[0] not in "{[":
        return None
    decoder = json.JSONDecoder()
    values, pos = [], 0
    while pos < len(text):
        try:
            value, pos = decoder.raw_decode(text, pos)
        except ValueError:
            return None
        values.append(value)
        while pos < len(text) and text[pos] in " \t\r\n,":
            pos += 1
    return values


def call_of(value: Any) -> tuple[str, Any] | None:
    """(name, arguments) of one tool call written as a JSON object, in the shapes models use:
    {"name", "arguments" | "parameters"} or {"type": "function", "function": {...}}."""
    if not isinstance(value, dict):
        return None
    if isinstance(value.get("function"), dict):
        value = value["function"]
    name = value.get("name")
    keys = _CALL_KEYS & set(value)
    if not isinstance(name, str) or len(keys) > 1 or set(value) - {"name", "type", "id", *_CALL_KEYS}:
        return None
    arguments = value[next(iter(keys))] if keys else {}
    return (name, arguments) if isinstance(arguments, (dict, str)) else None


# A tool result as this app writes them, an "ok" key with "result" or "error", or an error object.
def _result_shaped(value: Any) -> bool:
    if isinstance(value, list):
        return bool(value) and all(_result_shaped(v) or call_of(v) for v in value)
    if not isinstance(value, dict):
        return False
    keys = set(value)
    return ("ok" in keys and bool(keys & {"result", "error"})) or "error" in keys or {"code", "message"} <= keys


def looks_like_tool_text(text: str) -> bool:
    """Whether a reply is a tool call or tool result written as text rather than an answer. A reply
    that is plain JSON data the user asked for (no call or result shape) is not."""
    stripped = text.strip()
    if _TAG.match(stripped):
        return True
    values = whole_json(stripped)
    return bool(values) and all(call_of(v) is not None or _result_shaped(v) for v in values)
