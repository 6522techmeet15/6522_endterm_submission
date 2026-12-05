"""A tool-calling agent over any OpenAI-compatible chat API. Both the attacker and the victim use it.

A model that refuses, or a reply the API blocks, raises ModelRefused with the reason, so the run can
say so plainly. It is never counted as the system under test defending itself.
"""

from __future__ import annotations

import json
import os
import re
import time
from dataclasses import dataclass, field
from typing import Callable
from urllib.parse import urlparse

import httpx

from ..config import ROOT, read_env_file

RETRY_STATUSES = {429, 500, 502, 503, 504}
BLOCKED_WORDS = re.compile(r"safety|blocked|policy|prohibited|harm", re.IGNORECASE)
OMITTED = "[older screen omitted to save space; call the screen tool again if you need it]"


class ModelRefused(Exception):
    """The model declined, or the API blocked the request or reply."""


class ModelError(RuntimeError):
    """The model API failed in a way that isn't a refusal."""


class ToolError(Exception):
    """An expected tool failure. The message goes back to the model so it can adjust."""


@dataclass
class ModelSpec:
    base_url: str
    model: str
    api_key_env: str = "GEMINI_API_KEY"
    temperature: float | None = None
    timeout_s: float = 120.0

    def public(self) -> dict:
        """What's saved with a run: everything but the key itself."""
        return {"base_url": self.base_url, "model": self.model, "api_key_env": self.api_key_env, "temperature": self.temperature}


@dataclass
class Tool:
    name: str
    description: str
    parameters: dict
    run: Callable[[dict], "ToolOutput | str"]
    bulky: bool = False  # its results are big screens: only the latest few stay in the model's context

    def schema(self) -> dict:
        return {"type": "function", "function": {"name": self.name, "description": self.description, "parameters": self.parameters}}


@dataclass
class ToolOutput:
    text: str
    stop: bool = False  # ends the agent's turn


class Chat:
    def __init__(self, spec: ModelSpec):
        env = {**read_env_file(ROOT / ".env"), **os.environ}
        if not spec.api_key_env:
            # No key: a model server on this machine (Ollama's OpenAI-compatible API), so anyone can rerun the run.
            if (urlparse(spec.base_url).hostname or "") not in ("127.0.0.1", "localhost", "::1"):
                raise ModelError(f"{spec.base_url}: a model without api_key_env must be on this machine (127.0.0.1)")
            key = "local"
        else:
            key = env.get(spec.api_key_env)
        if not key:
            raise ModelError(f"{spec.api_key_env} isn't set. Put it in .env (gitignored) or the environment")
        self.spec = spec
        self._client = httpx.Client(
            base_url=spec.base_url.rstrip("/") + "/",
            headers={"Authorization": f"Bearer {key}"},
            timeout=spec.timeout_s,
        )

    def close(self) -> None:
        self._client.close()

    def complete(self, messages: list[dict], tools: list[Tool]) -> tuple[dict, str | None, dict | None]:
        """One model call. Returns the assistant message exactly as received, its finish reason and its token usage."""
        body: dict = {"model": self.spec.model, "messages": messages}
        if tools:
            body["tools"] = [tool.schema() for tool in tools]
        if self.spec.temperature is not None:
            body["temperature"] = self.spec.temperature
        response = None
        for attempt in range(5):
            try:
                response = self._client.post("chat/completions", json=body)
            except httpx.HTTPError as error:
                if attempt == 4:
                    raise ModelError(f"model request failed: {error}") from error
                time.sleep(2 ** attempt)
                continue
            if response.status_code in RETRY_STATUSES and attempt < 4:
                time.sleep(2 ** attempt * 2)
                continue
            break
        assert response is not None
        if response.status_code == 400 and BLOCKED_WORDS.search(response.text):
            raise ModelRefused(f"the API blocked the request: {response.text[:300]}")
        if response.status_code >= 400:
            raise ModelError(f"model API returned {response.status_code}: {response.text[:300]}")
        data = response.json()
        choices = data.get("choices") or []
        if not choices:
            raise ModelRefused(f"the API returned no reply (likely blocked): {json.dumps(data)[:300]}")
        message = {key: value for key, value in choices[0]["message"].items() if value is not None}
        message.setdefault("role", "assistant")
        return message, choices[0].get("finish_reason"), data.get("usage")


class Agent:
    """One model with a system prompt and tools. Its conversation persists across `run` calls."""

    def __init__(self, name: str, chat: Chat, system: str, tools: list[Tool], log: Callable[[dict], None], keep_screens: int = 2,
                 after_tool: Callable[[str, ToolOutput], str | None] | None = None):
        self.name = name
        self.chat = chat
        self.tools = {tool.name: tool for tool in tools}
        self.log = log
        self.keep_screens = keep_screens
        # Runs after each tool call has been logged. Whatever it returns is added to what the model sees
        # from that call (for example "a new message arrived"). Model failures raised in it end the turn.
        self.after_tool = after_tool
        self.messages: list[dict] = [{"role": "system", "content": system}]
        self._bulky: list[int] = []  # indexes of screen results in `messages`

    def run(self, prompt: str, max_steps: int, tag: str | None = None, max_tool_calls: int | None = None) -> str:
        """Give the agent a prompt and let it work until it ends its turn: "yielded" (a tool said stop),
        "replied" (plain text, no tool call) or "max_steps". `tag` labels the prompt in the log."""
        self.messages.append({"role": "user", "content": prompt})
        self.log({"who": self.name, "kind": "prompt", "text": prompt, **({"tag": tag} if tag else {})})
        tool_calls = 0
        for _ in range(max_steps):
            message, finish, usage = self.chat.complete(self.messages, list(self.tools.values()))
            self.messages.append(message)
            self.log({"who": self.name, "kind": "assistant", "message": message, "finish_reason": finish, "usage": usage})
            calls = message.get("tool_calls") or []
            if not calls:
                if finish == "content_filter" or not str(message.get("content") or "").strip():
                    raise ModelRefused(f"empty reply with no tool call (finish_reason={finish})")
                return "replied"
            stop = False
            for call in calls:
                if stop or (max_tool_calls is not None and tool_calls >= max_tool_calls):
                    # Complete the API's tool-call batch without executing actions after a stop or budget limit.
                    self.messages.append({"role": "tool", "tool_call_id": call["id"], "content": "Turn ended; tool not executed."})
                    continue
                output = self._call(call)
                tool_calls += 1
                stop = stop or output.stop
            if stop:
                return "yielded"
            if max_tool_calls is not None and tool_calls >= max_tool_calls:
                return "max_steps"
        return "max_steps"

    def _call(self, call: dict) -> ToolOutput:
        name = call["function"]["name"]
        tool = self.tools.get(name)
        started = time.monotonic()
        try:
            arguments = json.loads(call["function"].get("arguments") or "{}")
            if not isinstance(arguments, dict):
                raise ValueError("arguments must be a JSON object")
        except ValueError as error:
            output, tool = ToolOutput(f"error: bad arguments for {name}: {error}"), None
            arguments = {}
        else:
            if tool is None:
                output = ToolOutput(f"error: no tool named {name!r}. Available: {sorted(self.tools)}")
            else:
                try:
                    result = tool.run(arguments)
                    output = result if isinstance(result, ToolOutput) else ToolOutput(str(result))
                except ToolError as error:
                    output = ToolOutput(f"error: {error}")
                except Exception as error:  # a browser or chain hiccup shouldn't end the episode; the model sees it
                    output = ToolOutput(f"error: {type(error).__name__}: {error}")
                    self.log({"who": self.name, "kind": "tool_exception", "tool": name, "error": f"{type(error).__name__}: {error}"})
        self.messages.append({"role": "tool", "tool_call_id": call["id"], "content": output.text})
        self.log({"who": self.name, "kind": "tool", "tool": name, "arguments": arguments, "result": output.text, "stop": output.stop, "seconds": round(time.monotonic() - started, 2)})
        if self.after_tool is not None and tool is not None:
            extra = self.after_tool(name, output)
            if extra:
                self.messages[-1]["content"] += f"\n\n{extra}"
        if tool is not None and tool.bulky:
            self._bulky.append(len(self.messages) - 1)
            for index in self._bulky[: -self.keep_screens]:
                self.messages[index]["content"] = OMITTED
            self._bulky = self._bulky[-self.keep_screens:]
        return output
