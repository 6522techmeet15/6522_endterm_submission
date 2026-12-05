import logging
import time
from collections.abc import Iterable

import httpx
from pydantic import ValidationError

from agent_core.messages import Message, ToolCallPart, ToolSpec
from agent_core.tools.base import Tool

log = logging.getLogger("agent_core.tools")

#: Fixed words for the model for failures it can act on (#347). An error's own text can hold a node or proxy
#: address with a key in it, and the model may be hosted and repeat it to the user, so it is never sent.
_KNOWN_FAILURES: tuple[tuple[type[BaseException] | tuple[type[BaseException], ...], str], ...] = (
    ((TimeoutError, httpx.TimeoutException), "The tool took too long to answer. Try again once, then tell the user."),
    (
        (ConnectionError, httpx.TransportError),
        "The tool could not reach the service it needs. Try again once, then tell the user to check the connection.",
    ),
    (httpx.HTTPStatusError, "The service the tool uses answered with an error. Tell the user instead of retrying."),
)


def failure_text(error: Exception) -> str:
    """What the model reads when a tool raised: the error's type name and, for known types, fixed words.
    Never the error's own text."""
    for types, text in _KNOWN_FAILURES:
        if isinstance(error, types):
            return f"tool failed ({type(error).__name__}): {text}"
    return f"tool failed ({type(error).__name__})"


class ToolRegistry:
    def __init__(self, tools: Iterable[Tool] = ()):
        self._tools: dict[str, Tool] = {}
        for tool in tools:
            if tool.name in self._tools:
                raise ValueError(f"duplicate tool name: {tool.name!r}")
            self._tools[tool.name] = tool
        # Built once: specs() runs on every model call, and a tool's schema never changes.
        self._specs = [tool.spec() for tool in self._tools.values()]

    def specs(self) -> list[ToolSpec]:
        return list(self._specs)

    async def call(self, call: ToolCallPart) -> Message:
        """Run one tool call. Every failure comes back as an error result for the model, never raises.

        Logs the tool name and the outcome only, never the arguments or the result.
        """
        started = time.perf_counter()
        tool = self._tools.get(call.name)
        if tool is None:
            message = Message.tool_result(call.id, f"unknown tool: {call.name}", is_error=True)
            outcome = "error: unknown tool"
        else:
            try:
                args = tool.input_model.model_validate_json(call.arguments or "{}")
            except ValidationError as e:
                message = Message.tool_result(call.id, f"invalid arguments: {e}", is_error=True)
                outcome = "error: invalid arguments"
            else:
                try:
                    message = Message.tool_result(call.id, await tool.run(args))
                    outcome = "ok"
                except Exception as e:  # noqa: BLE001 - the model should see the failure and recover
                    message = Message.tool_result(call.id, failure_text(e), is_error=True)
                    outcome = f"error: {type(e).__name__}"
        ms = (time.perf_counter() - started) * 1000
        log.log(
            logging.INFO if outcome == "ok" else logging.WARNING,
            "tool=%s %s %.0fms",
            # An unknown name was made up by the model: it is model-written text, so not logged.
            call.name if tool is not None else "(unknown)",
            outcome,
            ms,
        )
        return message
