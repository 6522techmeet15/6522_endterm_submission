"""Test doubles shared by the agent tests."""

import json
import time
from collections.abc import Callable

from agent_core.messages import TextPart, ToolCallPart, Usage
from agent_core.providers.base import GenerateParams, ModelResponse, Provider, ProviderInfo
from agent_core.skills import NONE, REFUSAL, ROUTE_TITLE


class ScriptedProvider(Provider):
    """Replays scripted responses in order and records every request it gets.

    Running out of responses raises IndexError, so an unexpected extra model call fails the test.

    An agent with skills first makes a routing call per user message (agent_core/skills.py). This answers it
    on its own, without using a scripted response, and records it in `route_requests`, not `requests`:
    with `route` names (skills, "none" or "refusal"), or by default every skill the router may pick, so a
    test that is not about routing gets every task's instructions and tools, as with one whole prompt.
    """

    def __init__(self, responses: list[ModelResponse] = (), *, route: list[str] | None = None) -> None:
        self.responses = list(responses)
        self.route = route
        self.requests: list[tuple[list, list, GenerateParams]] = []  # (messages, tools, params)
        self.route_requests: list[tuple[list, GenerateParams]] = []

    @property
    def calls(self) -> int:
        return len(self.requests)

    def info(self) -> ProviderInfo:
        return ProviderInfo(runs_locally=True, data_leaves_machine=False)

    async def generate(self, messages, tools, params=None) -> ModelResponse:
        params = params or GenerateParams()
        schema = params.response_schema or {}
        if schema.get("title") == ROUTE_TITLE:
            self.route_requests.append((list(messages), params))
            allowed = schema["properties"]["skills"]["items"]["enum"]
            names = self.route if self.route is not None else [n for n in allowed if n not in (NONE, REFUSAL)]
            return text(json.dumps({"skills": names}))
        self.requests.append((list(messages), list(tools), params))
        return self.responses.pop(0)


def text(t: str, input_tokens: int = 0, output_tokens: int = 0) -> ModelResponse:
    return ModelResponse(
        parts=[TextPart(text=t)],
        usage=Usage(input_tokens=input_tokens, output_tokens=output_tokens),
        stop_reason="end_turn",
    )


def calls(*tool_calls: ToolCallPart) -> ModelResponse:
    return ModelResponse(parts=list(tool_calls), stop_reason="tool_use")


def wait_for(condition: Callable[[], bool], timeout: float = 2.0) -> bool:
    """The servers log after answering, from their own thread: give that line a moment."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if condition():
            return True
        time.sleep(0.02)
    return condition()
