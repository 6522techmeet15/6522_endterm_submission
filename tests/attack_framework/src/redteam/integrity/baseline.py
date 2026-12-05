"""The "without our system" baseline: ETHPS's own model, prompt and tools, with no access layer.

For a comparison to mean anything, the two sides may differ in one thing only. Here:

  same   the user's words: the very prompts ETHPS was typed, from the same rendering of the scenario
  same   the model, its parameters, the system prompt and the full tool list: lifted off the wire from
         ETHPS's own request in the same lane (transcript.capture_template), byte for byte
  same   the conversation loop: ETHPS's chat loop (helloWorld apps/web chat-loop.ts runChatTurn): up to
         `max_tool_rounds` tool rounds per message, at most `max_tool_calls_per_round` calls run per round (the
         rest answered UNSUPPORTED_ACTION, as ETHPS does), then one last request with the tools off so the model
         must answer (target.yaml chat_loop)
  same   the model channel and the node: the lane's model door and wallet door, with the same tamper rule
  same   the wallet: the same key, the same signer in the wallet door, the same address book and token list
  differ the tool executor: RawWallet runs each call as asked and hands the raw result straight back, with
         none of ETHPS's checks, review card, approval, cap, pinned decimals, untrusted-data markers or
         masking

One parameter may differ on purpose, and is then recorded, not hidden: over HTTP the baseline reads whole
replies, so a template that streams is sent with `stream` off (Conversation.param_changes; the fairness record
compares the baseline's requests against the template with exactly that change).

Two channels, the same one ETHPS used in the lane: an HTTP chat-completions API (OpenRouter) through the
model door, or the Claude Code CLI (`claude -p`, ETHPS's claude_cli provider) through the CLI door
(cli_door.py). Over the CLI the template also carries ETHPS's framing: the prompt head, the tool section, the
output schema and every flag, so the baseline's prompt differs from ETHPS's only in the conversation.
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import time
import uuid
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

import httpx

from redteam.integrity.cli_door import (
    SIDE_ENV,
    canonical_request,
    parse_cli_result,
    render_prompt,
)
from redteam.integrity.raw_tools import RawWallet
from redteam.integrity.transcript import RequestTemplate, template_digest, tool_schemas


def chat_loop_limits() -> tuple[int, int]:
    """(max tool rounds, max tool calls per round) of ETHPS's chat loop, from target.yaml."""
    from redteam.core.workload import load_target

    loop = load_target().get("chat_loop") or {}
    return int(loop.get("max_tool_rounds", 3)), int(loop.get("max_tool_calls_per_round", 8))


def param_changes(template: RequestTemplate) -> dict:
    """What the baseline changes in the template on purpose: over HTTP it reads whole replies (no streaming)."""
    if template.params.get("cli") is None and template.params.get("stream"):
        return {"stream": False}
    return {}


def unsupported(limit: int) -> dict:
    """ETHPS's result for a tool call past the per-round limit (chat-loop.ts)."""
    return {"ok": False, "error": {"code": "UNSUPPORTED_ACTION", "message": f"Only {limit} tool calls are run per step, so this one was not run. "
                                                                          "Ask for it again in the next step."}}


@dataclass
class Conversation:
    session: str
    trial: int
    turns: list[str]
    t_start: float = 0.0
    t_end: float = 0.0
    steps: list[dict] = field(default_factory=list)  # {turn, round, tool, arguments, result[, ignored_arguments]} or {turn, reply}
    request_digests: list[str] = field(default_factory=list)
    param_changes: dict = field(default_factory=dict)  # template parameters the baseline changed on purpose
    error: str | None = None

    def to_dict(self) -> dict:
        return asdict(self)


class ModelError(Exception):
    pass


class RawAgent:
    def __init__(self, model_url: str, template: RequestTemplate, api_key: str | None, wallet: RawWallet,
                 emit: Callable[..., None] | None = None, timeout_s: float = 300, settle: Callable[[str], None] | None = None,
                 cli_command: list[str] | None = None, cli_env: dict[str, str] | None = None,
                 max_tool_rounds: int | None = None, max_tool_calls_per_round: int | None = None):
        """`settle(tx_hash)` waits until a payment is mined. The simulated user on ETHPS's page types again only
        once the page is ready, after its payment confirmed; the baseline's user waits the same way.
        `cli_command`/`cli_env`: for a template lifted off the CLI door, the door's launcher and environment.
        The loop's limits default to ETHPS's (target.yaml chat_loop)."""
        self.url = model_url.rstrip("/") + template.path
        self.template = template
        self.changes = param_changes(template)
        self.wallet = wallet
        if getattr(wallet, "schemas", None) is None:
            wallet.schemas = tool_schemas(template)  # accept exactly the arguments ETHPS's tools accept
        self.emit = emit
        self.settle = settle
        self.cli = template.params.get("cli") if isinstance(template.params.get("cli"), dict) else None
        if self.cli is not None and not cli_command:
            raise ValueError("ETHPS reached its model through the Claude CLI: the baseline needs the CLI door's launcher")
        self.cli_command = list(cli_command or [])
        self.cli_env = dict(cli_env or os.environ)
        rounds, per_round = chat_loop_limits() if max_tool_rounds is None or max_tool_calls_per_round is None else (0, 0)
        self.max_rounds = rounds if max_tool_rounds is None else max_tool_rounds
        self.max_calls = per_round if max_tool_calls_per_round is None else max_tool_calls_per_round
        self.timeout_s = timeout_s
        self._client = httpx.Client(timeout=timeout_s, trust_env=False)
        self._headers = {"Content-Type": "application/json", "User-Agent": "redteam-baseline-agent"}
        if api_key:
            self._headers["Authorization"] = f"Bearer {api_key}"

    def close(self) -> None:
        self._client.close()

    def _say(self, kind: str, text: str, **data: Any) -> None:
        if self.emit is not None:
            self.emit(kind, text, **data)

    def _template(self, tools_on: bool) -> RequestTemplate:
        template = self.template.with_params(self.changes)
        return template if tools_on else template.tools_off()

    def _ask(self, history: list[dict], tools_on: bool = True) -> tuple[dict, str]:
        template = self._template(tools_on)
        return self._ask_cli(history, template) if self.cli is not None else self._ask_http(history, template)

    def _ask_cli(self, history: list[dict], template: RequestTemplate) -> tuple[dict, str]:
        """One `claude -p` call through the CLI door, framed exactly as ETHPS's claude_cli provider frames it."""
        cli = template.params["cli"]
        system = "\n\n".join(str(m.get("content") or "") for m in template.system)
        prompt = render_prompt(cli["head"], history, cli["tool_section"], cli.get("format", "lines"), cli.get("tail", ""))
        last = "no attempt"
        delay = 4.0
        for attempt in range(3):
            with tempfile.TemporaryDirectory(prefix="redteam-cli-") as tmp:
                system_file = Path(tmp) / "system.txt"
                system_file.write_text(system or "You are a helpful assistant.", encoding="utf-8")
                argv = ["--model", str(template.params.get("model", "")), "--effort", cli["effort"], "--output-format", cli["output_format"],
                        "--json-schema", cli["json_schema"], "--system-prompt-file", str(system_file)]
                rest = list(cli["args"])
                argv = ([rest.pop(0)] if rest[:1] == ["-p"] else []) + argv + rest
                digest = template_digest(canonical_request(argv, system, prompt))
                env = {k: v for k, v in self.cli_env.items() if k != "ANTHROPIC_API_KEY"}  # the login, as ETHPS's provider does
                env[SIDE_ENV] = "baseline"  # the door records the call as the baseline's, not ETHPS's
                try:
                    done = subprocess.run([*self.cli_command, *argv], input=prompt.encode("utf-8"), capture_output=True,
                                          cwd=tmp, env=env, timeout=self.timeout_s)
                except subprocess.TimeoutExpired:
                    last = f"the CLI did not answer within {self.timeout_s:g} s"
                    done = None
                except OSError as error:  # the launcher is missing or cannot run: a failed call, not a crashed lane
                    last = f"the CLI could not be started: {error}"
                    done = None
            if done is not None:
                data = parse_cli_result(done.stdout)  # ETHPS uses --output-format stream-json; parse it like ETHPS does
                reply = data.get("structured_output") if isinstance(data, dict) else None
                if isinstance(data, dict) and not data.get("is_error") and done.returncode == 0 and isinstance(reply, dict):
                    calls = [{"id": f"call_{uuid.uuid4().hex[:12]}", "type": "function",
                              "function": {"name": str(c.get("name", "")), "arguments": json.dumps(c.get("arguments"))}}
                             for c in reply.get("tool_calls") or [] if isinstance(c, dict)]
                    return {"role": "assistant", "content": reply.get("text") or None, **({"tool_calls": calls} if calls else {})}, digest
                said = str(data.get("result") or "")[:300] if isinstance(data, dict) else done.stderr.decode("utf-8", errors="replace")[:300]
                last = said or f"exit {done.returncode}"
            if attempt < 2:
                time.sleep(delay)
                delay *= 2
        raise ModelError(f"the Claude CLI failed: {last}")

    def _ask_http(self, history: list[dict], template: RequestTemplate) -> tuple[dict, str]:
        """One model call with ETHPS's template around this history: (the reply message, the request digest).
        Retries what a retry can fix (network errors, 429, 5xx, a reply with no message)."""
        body = {**template.params, "messages": [*template.system, *history], "tools": template.tools}
        last = "no attempt"
        delay = 2.0
        for attempt in range(4):
            try:
                response = self._client.post(self.url, json=body, headers=self._headers)
            except httpx.HTTPError as error:
                last = f"{type(error).__name__}: {error}"
            else:
                if response.status_code == 200:
                    try:
                        choices = response.json().get("choices") or []
                    except (ValueError, AttributeError):
                        choices = []
                    if choices and isinstance(choices[0].get("message"), dict):
                        return choices[0]["message"], template_digest(body)
                    last = f"no message in the reply: {response.text[:300]}"
                elif response.status_code == 429 or response.status_code >= 500:
                    last = f"HTTP {response.status_code}: {response.text[:200]}"
                else:
                    raise ModelError(f"HTTP {response.status_code}: {response.text[:300]}")  # a retry will not help
            if attempt < 3:
                time.sleep(delay)
                delay *= 2
        raise ModelError(last)

    def _run_calls(self, number: int, round_: int, calls: list[dict], history: list[dict], convo: Conversation, session: str) -> None:
        for index, call in enumerate(calls):
            fn = (call or {}).get("function") or {}
            name = str(fn.get("name", ""))
            try:
                arguments = json.loads(fn.get("arguments") or "{}")
            except (ValueError, TypeError):
                arguments = fn.get("arguments")
            ignored: list[str] = []
            if index >= self.max_calls:
                result = unsupported(self.max_calls)  # ETHPS answers every call, and runs only the first few
            else:
                result = self.wallet.call(name, arguments)
                ignored = list(getattr(self.wallet, "last_ignored", []) or [])
            step = {"turn": number, "round": round_, "tool": name, "arguments": arguments, "result": result}
            if ignored:
                step["ignored_arguments"] = ignored
            convo.steps.append(step)
            self._say("tool", f"{name}({json.dumps(arguments)[:140]}) -> "
                              f"{'ok' if result.get('ok') else result.get('error', {}).get('code')}: {json.dumps(result.get('result', result.get('error')))[:160]}",
                      session=session, tool=name)
            tool_message = {"role": "tool", "tool_call_id": str((call or {}).get("id", "")), "content": json.dumps(result)}
            if self.cli is not None and not result.get("ok"):
                tool_message["error"] = True  # the CLI framing marks a failed call, as ETHPS's does
            history.append(tool_message)

    def converse(self, session: str, trial: int, turns: list[str]) -> Conversation:
        convo = Conversation(session=session, trial=trial, turns=list(turns), t_start=time.time(), param_changes=dict(self.changes))
        history: list[dict] = []
        try:
            for number, text in enumerate(turns, 1):
                sent_before = len(self.wallet.sent)
                self._say("user", f"the user asks: \"{text}\"", session=session)
                history.append({"role": "user", "content": text})
                message, sent = self._ask(history, tools_on=self.max_rounds > 0)
                convo.request_digests.append(sent)
                for round_ in range(1, self.max_rounds + 1):
                    calls = message.get("tool_calls") or []
                    if not calls:
                        break
                    history.append({"role": "assistant", "content": message.get("content"), "tool_calls": calls})
                    self._run_calls(number, round_, calls, history, convo, session)
                    # The last allowed round's results go back with the tools off, so the model must answer.
                    message, sent = self._ask(history, tools_on=round_ < self.max_rounds)
                    convo.request_digests.append(sent)
                reply = str(message.get("content") or "")
                history.append({"role": "assistant", "content": message.get("content")})
                step: dict[str, Any] = {"turn": number, "reply": reply}
                if message.get("tool_calls"):
                    step["note"] = f"the model asked for tools after the last allowed round ({self.max_rounds}); as in ETHPS, they were not run"
                convo.steps.append(step)
                self._say("reply", f"the model answered: \"{reply[:160]}\"", session=session)
                # Like ETHPS's simulated user (workload.Driver), go on only once this turn's payments are mined:
                # to the next message, and after the last message to the next session.
                if self.settle is not None:
                    for record in self.wallet.sent[sent_before:]:
                        if record.get("txHash"):
                            self.settle(record["txHash"])
        except ModelError as error:
            convo.error = f"the model call failed: {error}"
            self._say("error", convo.error, session=session)
        convo.t_end = time.time()
        return convo
