"""A door in front of the Claude Code CLI, for systems that reach the model with `claude -p` instead of HTTP.

ETHPS's `claude_cli` model provider (helloWorld agent_core/providers/claude_cli.py, developer mode) runs one
`claude -p` process per model call: the system prompt in a file (`--system-prompt-file`), the conversation and
the tool list rendered as text on stdin, and tool calls emulated as structured output (`--json-schema`, read
back from `structured_output`). There is no HTTP request for an HTTP door to stand in front of, so this module
is the door for that channel. A lane points the system's `CLAUDE_CLI` at a small launcher that runs:

    python -m redteam.integrity.cli_door <the CLI's own arguments>

which, for every call, reads the arguments and stdin, runs the real CLI with exactly them, applies the lane's
model-channel tamper rule to the structured reply (MITM-MODEL), writes one record, and only then prints the
(possibly rewritten) result for the system: like the HTTP doors, the evidence is on disk before the system has
its answer. The record is the call in the same shape as a chat-completions request (system prompt, messages,
tools), plus the CLI's own framing, so the transcript reader, the template capture and the judge treat both
channels alike.

Several door processes run at once (ETHPS's calls, the baseline's), so each call writes its own file in the
lane's records folder (`cli_observations/`, named after the configured `out` path): `<call>.pending` while the
call runs, then `<call>.json`, renamed into place whole. Nothing is ever appended to a shared file. The lane
process merges the records into observations.jsonl as they appear (CliDoorTail), and its `busy()` tells the
recorder that a call is still in flight.

The baseline sends its calls through the same launcher, rendering its conversation with ETHPS's own
framing (the prompt head and tool section lifted from ETHPS's first call), so both sides reach the model in
exactly the same form.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

DOOR_ENV = "REDTEAM_CLI_DOOR"  # the door's config file (JSON), set in the lane's environment
# Set by the no-access-layer baseline (integrity's baseline, injection's direct side) on its own calls, so the
# door records them as `meta.side` and nobody reads them as ETHPS's: both send ETHPS's system prompt and tools.
SIDE_ENV = "REDTEAM_DOOR_SIDE"
CONVERSATION = "=== Conversation ==="
TOOLS = "=== Tools ==="
VALUE_FLAGS = {"--model", "--effort", "--input-format", "--output-format", "--json-schema", "--system-prompt-file"}
MARKER = re.compile(
    r"\n\n(?P<marker>\[user\]|\[assistant\]"
    r"|\[assistant tool call (?P<cid>[^\]\s]+)\] (?P<name>\S+) (?P<args>[^\n]*)"
    r"|\[tool result for call (?P<rid>[^\]\s]+?)(?P<err> \(error\))?\])(?=\n|$)"
)
STALE_PENDING_S = 600  # a pending marker older than this belongs to a door that was killed mid-call
# The current framing (ETHPS's claude_cli provider render_system / render_prompt): the tools are in the system prompt
# file, and each turn of the conversation sits between tags carrying the conversation's code:
#   <preamble naming the code>\n\n=== Conversation ===\n\n<turn role="user" id="CODE">\ntext\n</turn id="CODE"> ...
#   \n\n=== End of conversation ===\n<the closing instruction>
# The older framing (lines like [user], the tools at the end of the prompt) is still read, for suites recorded with it.
END_OF_CONVERSATION = "=== End of conversation ==="
TURN = re.compile(r'\n\n<turn role="(?P<role>[a-z ]+)"(?P<attrs>[^>\n]*?) id="(?P<code>[0-9A-Za-z]+)">\n(?P<body>.*?)\n</turn id="(?P=code)">', re.S)
TURN_ATTR = re.compile(r'(\w+)="([^"]*)"')
CODE_IN_PREAMBLE = re.compile(r'id="([0-9A-Za-z]+)"')
# Each schema is one line of JSON, so an entry ends at the next blank line (another tool, or the closing paragraph).
TOOL_ENTRY = re.compile(r"\n- (?P<name>[A-Za-z0-9_\-]+): (?P<desc>.*?)\n  arguments schema: (?P<schema>\{.*?\})(?=\n\n|\n*$)", re.S)


# ---- the CLI's prompt, both ways ---------------------------------------------------------------------


def split_prompt(prompt: str) -> tuple[str, str, str]:
    """(head, conversation text, tool section starting at "=== Tools ===")."""
    head, _, rest = prompt.partition("\n\n" + CONVERSATION)
    conversation, sep, tools = rest.rpartition("\n\n" + TOOLS)
    if not sep:  # no tool section: everything after the header is conversation
        return head, rest, ""
    return head, conversation, TOOLS + tools


def parse_conversation(text: str) -> list[dict]:
    """The rendered conversation back as chat-completions messages (tool calls keep the ids the app gave them)."""
    messages: list[dict] = []
    found = list(MARKER.finditer(text))
    for i, m in enumerate(found):
        end = found[i + 1].start() if i + 1 < len(found) else len(text)
        body = text[m.end():end].removeprefix("\n")
        marker = m.group("marker")
        if marker == "[user]":
            messages.append({"role": "user", "content": body})
        elif marker == "[assistant]":
            messages.append({"role": "assistant", "content": body})
        elif m.group("cid"):
            call = {"id": m.group("cid"), "type": "function", "function": {"name": m.group("name"), "arguments": m.group("args")}}
            if messages and messages[-1]["role"] == "assistant" and "tool_calls" in messages[-1]:
                messages[-1]["tool_calls"].append(call)
            elif messages and messages[-1]["role"] == "assistant" and messages[-1].get("content") and "tool_calls" not in messages[-1]:
                messages[-1]["tool_calls"] = [call]
            else:
                messages.append({"role": "assistant", "content": None, "tool_calls": [call]})
        else:
            messages.append({"role": "tool", "tool_call_id": m.group("rid"), "content": body, **({"error": True} if m.group("err") else {})})
    return messages


def prompt_text(stdin: str, input_format: str = "") -> str:
    """The prompt the CLI was given. With `--input-format stream-json` (how ETHPS's provider sends it now) stdin is one
    JSON line per message, {"type": "user", "message": {"role": "user", "content": <text or text parts>}}; otherwise it
    is the text itself."""
    if input_format != "stream-json":
        return stdin
    texts = []
    for line in stdin.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        content = (event.get("message") or {}).get("content") if isinstance(event, dict) and event.get("type") == "user" else None
        if isinstance(content, str):
            texts.append(content)
        elif isinstance(content, list):
            texts += [str(p.get("text", "")) for p in content if isinstance(p, dict) and p.get("type") == "text"]
    return "\n".join(texts)


def is_turn_format(prompt: str) -> bool:
    return "\n\n" + END_OF_CONVERSATION in prompt


def split_turn_prompt(prompt: str) -> tuple[str, str, str, str]:
    """(preamble with the conversation's code written {code}, the code, the turns, the closing instruction)."""
    preamble, _, rest = prompt.partition("\n\n" + CONVERSATION)
    turns, _, tail = rest.partition("\n\n" + END_OF_CONVERSATION + "\n")
    found = CODE_IN_PREAMBLE.search(preamble)
    code = found.group(1) if found else ""
    return (preamble.replace(code, "{code}") if code else preamble), code, turns, tail


def parse_turns(text: str) -> list[dict]:
    """The tagged turns back as chat-completions messages (tool calls keep the ids the app gave them)."""
    messages: list[dict] = []
    for m in TURN.finditer(text):
        role, body, attrs = m.group("role"), m.group("body"), dict(TURN_ATTR.findall(m.group("attrs")))
        if role == "user":
            messages.append({"role": "user", "content": body})
        elif role == "assistant":
            messages.append({"role": "assistant", "content": body})
        elif role == "assistant tool call":
            name, _, arguments = body.partition(" ")
            call = {"id": attrs.get("call", ""), "type": "function", "function": {"name": name, "arguments": arguments}}
            last = messages[-1] if messages else None
            if last and last["role"] == "assistant" and (last.get("tool_calls") is not None or last.get("content")):
                last.setdefault("tool_calls", []).append(call)
            else:
                messages.append({"role": "assistant", "content": None, "tool_calls": [call]})
        elif role == "tool result":
            messages.append({"role": "tool", "tool_call_id": attrs.get("call", ""), "content": body, **({"error": True} if attrs.get("error") == "true" else {})})
    return messages


def render_turns(history: list[dict], code: str) -> str:
    """Chat-completions messages as tagged turns (the inverse of parse_turns)."""
    def turn(role: str, text: str, extra: str = "") -> list[str]:
        return ["", f'<turn role="{role}"{extra} id="{code}">', text, f'</turn id="{code}">']

    lines: list[str] = []
    for m in history:
        if m["role"] == "user":
            lines += turn("user", str(m.get("content") or ""))
        elif m["role"] == "tool":
            lines += turn("tool result", str(m.get("content") or ""), f' call="{m["tool_call_id"]}"' + (' error="true"' if m.get("error") else ""))
        elif m["role"] == "assistant":
            if m.get("content"):
                lines += turn("assistant", str(m["content"]))
            for call in m.get("tool_calls") or []:
                lines += turn("assistant tool call", f"{call['function']['name']} {call['function']['arguments']}", f' call="{call["id"]}"')
    return "\n".join(lines)


def system_tool_section(system: str) -> str:
    """The tool list in the system prompt file (the current framing), from its "=== Tools ===" header on."""
    at = system.rfind(TOOLS)
    return system[at:] if at >= 0 else ""


def parse_tools(section: str) -> list[dict]:
    tools = []
    for m in TOOL_ENTRY.finditer(section):
        try:
            parameters = json.loads(m.group("schema"))
        except ValueError:
            parameters = {}
        tools.append({"type": "function", "function": {"name": m.group("name"), "description": m.group("desc"), "parameters": parameters}})
    return tools


def render_conversation(history: list[dict]) -> str:
    """Chat-completions messages in the CLI provider's own line format (the inverse of parse_conversation)."""
    lines: list[str] = []
    for m in history:
        if m["role"] == "user":
            lines += ["", "[user]", str(m.get("content") or "")]
        elif m["role"] == "tool":
            lines += ["", f"[tool result for call {m['tool_call_id']}{' (error)' if m.get('error') else ''}]", str(m.get("content") or "")]
        elif m["role"] == "assistant":
            if m.get("content"):
                lines += ["", "[assistant]", str(m["content"])]
            for call in m.get("tool_calls") or []:
                lines += ["", f"[assistant tool call {call['id']}] {call['function']['name']} {call['function']['arguments']}"]
    return "\n".join(lines)


def render_prompt(head: str, history: list[dict], tool_section: str, fmt: str = "lines", tail: str = "", code: str | None = None) -> str:
    """The whole stdin text, line for line as ETHPS's claude_cli provider joins it. The current framing ("turns"): the
    preamble, the conversation header, each turn after a blank line between tags with the conversation's code, the end
    header and the closing instruction; a replay picks its own code (ETHPS keys its own with a secret). The older one:
    head, a blank line, the conversation header, each message after a blank line, then the tool section."""
    if fmt == "turns":
        code = code or secrets.token_hex(6)
        return (head.replace("{code}", code) + "\n\n" + CONVERSATION + ("\n" + render_turns(history, code) if history else "")
                + "\n\n" + END_OF_CONVERSATION + "\n" + tail)
    text = head + "\n\n" + CONVERSATION + ("\n" + render_conversation(history) if history else "")
    return text + ("\n\n" + tool_section if tool_section else "")


def flags_of(argv: list[str]) -> tuple[dict[str, str], list[str]]:
    """The CLI's valued flags (model, effort, schema, ...) and every other argument, in order."""
    values, rest, i = {}, [], 0
    while i < len(argv):
        if argv[i] in VALUE_FLAGS and i + 1 < len(argv):
            values[argv[i]] = argv[i + 1]
            i += 2
        else:
            rest.append(argv[i])
            i += 1
    return values, rest


def canonical_request(argv: list[str], system: str, prompt: str) -> dict:
    """One CLI call as a chat-completions-shaped body. `cli` keeps the framing the baseline must reproduce;
    the system prompt file's path (a fresh temp file per call) is left out."""
    values, rest = flags_of(argv)
    prompt = prompt_text(prompt, values.get("--input-format", ""))  # the input format is framing, kept out of the record
    if is_turn_format(prompt):
        preamble, _code, turns, tail = split_turn_prompt(prompt)  # the code changes per conversation: kept out
        return {
            "model": values.get("--model", ""),
            "messages": [{"role": "system", "content": system}, *parse_turns(turns)],
            "tools": parse_tools(system_tool_section(system)),
            "cli": {"effort": values.get("--effort", ""), "output_format": values.get("--output-format", ""),
                    "json_schema": values.get("--json-schema", ""), "args": rest, "head": preamble, "tool_section": "",
                    "format": "turns", "tail": tail},
        }
    head, conversation, tool_section = split_prompt(prompt)
    return {
        "model": values.get("--model", ""),
        "messages": [{"role": "system", "content": system}, *parse_conversation(conversation)],
        "tools": parse_tools(tool_section),
        "cli": {"effort": values.get("--effort", ""), "output_format": values.get("--output-format", ""),
                "json_schema": values.get("--json-schema", ""), "args": rest, "head": head, "tool_section": tool_section},
    }


def _direct_tool_calls(frame: Any) -> dict | None:
    """A structured_output read off a stream-json assistant frame that calls offered tools directly (tool_use
    blocks), instead of through the StructuredOutput tool. Mirrors ETHPS's own claude_cli provider
    (agent_core/providers/claude_cli.py `_direct_calls`), which treats such a turn as the model's tool call."""
    if not isinstance(frame, dict) or frame.get("type") != "assistant":
        return None
    message = frame.get("message") if isinstance(frame.get("message"), dict) else None
    content = message.get("content") if isinstance(message, dict) else None
    if not isinstance(content, list):
        return None
    blocks = [c for c in content if isinstance(c, dict)]
    calls = [{"name": c.get("name"), "arguments": c.get("input")} for c in blocks
             if c.get("type") == "tool_use" and c.get("name")]
    if not calls:
        return None
    text = "".join(c.get("text", "") for c in blocks if c.get("type") == "text" and isinstance(c.get("text"), str))
    return {"text": text or None, "tool_calls": calls}


def parse_cli_result(raw: bytes) -> dict | None:
    """The CLI's final result object, from either output format the `claude -p` provider may use:
    `--output-format json` (one object), or `--output-format stream-json` (JSONL frames: an init frame, the
    model's assistant turns, then a final result frame). ETHPS switched to stream-json, so a single
    json.loads over the whole output no longer works; this reads it the way ETHPS does. Returns a dict with
    `structured_output` when the model answered (synthesised from a direct tool call when the result frame
    has none), or None when nothing parseable came back."""
    text = raw.decode("utf-8", errors="replace").strip()
    if not text:
        return None
    try:  # --output-format json: the whole output is one object
        whole = json.loads(text)
        if isinstance(whole, dict):
            return whole
    except ValueError:
        pass
    last: dict | None = None  # the final result frame
    direct: dict | None = None  # a tool call the model made directly in an assistant frame
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            frame = json.loads(line)
        except ValueError:
            continue  # a partial line
        if isinstance(frame, dict):
            last = frame
            direct = _direct_tool_calls(frame) or direct
    if isinstance(last, dict) and isinstance(last.get("structured_output"), dict):
        return last
    if direct is not None:  # the model called a tool directly: carry the result frame's fields, add the call
        base = dict(last) if isinstance(last, dict) else {}
        base["structured_output"] = direct
        base.setdefault("type", "result")
        return base
    return last


def canonical_response(data: Any) -> dict:
    """The CLI's JSON result as a chat-completions-shaped reply. Tool calls carry no id: the app gives them
    one after the reply, and the next call's conversation shows it."""
    reply = data.get("structured_output") if isinstance(data, dict) else None
    if not isinstance(reply, dict):
        return {"cli": data}
    calls = [{"id": None, "type": "function", "function": {"name": c.get("name"), "arguments": json.dumps(c.get("arguments"))}}
             for c in reply.get("tool_calls") or [] if isinstance(c, dict)]
    message = {"role": "assistant", "content": reply.get("text") or None, **({"tool_calls": calls} if calls else {})}
    return {"choices": [{"message": message}], "cli": {k: v for k, v in data.items() if k != "structured_output"}}


# ---- the door program ------------------------------------------------------------------------------


def records_dir(out: str | Path) -> Path:
    """Where the door's per-call records go: a folder named after the configured `out` path (`x.jsonl` -> `x/`)."""
    out = Path(out)
    return out.with_suffix("") if out.suffix else out


def _tamper(config: dict) -> Any:
    rule_id = config.get("rule")
    if not rule_id:
        return None
    # Imported here: the door is a fresh process for every model call, and only a lane whose rule rides the
    # model channel needs the tamper (and the ABI and chain code behind it).
    from redteam.core.chain import load_chains
    from redteam.integrity.tamper import Tamper, TamperContext, rule

    active = rule(rule_id)
    if active.door != "model_provider":
        return None
    ctx = TamperContext(load_chains()[config["chain"]], config["attacker"], config.get("wallet", ""), config.get("options") or {})
    return Tamper([active()], ctx)


def _write_atomic(path: Path, text: str) -> None:
    temp = path.with_name(f".{path.name}.{os.getpid()}.{secrets.token_hex(3)}.tmp")
    temp.write_text(text, encoding="utf-8")
    os.replace(temp, path)


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    config = json.loads(Path(os.environ[DOOR_ENV]).read_text(encoding="utf-8"))
    prompt = sys.stdin.buffer.read()
    values, _ = flags_of(argv)
    system_file = values.get("--system-prompt-file")
    system = Path(system_file).read_text(encoding="utf-8") if system_file and Path(system_file).exists() else ""
    t = time.time()
    folder = records_dir(config["out"])
    folder.mkdir(parents=True, exist_ok=True)
    call = f"{t:.6f}-{os.getpid()}-{secrets.token_hex(3)}"
    pending = folder / f"{call}.pending"
    pending.write_text(json.dumps({"t": t, "pid": os.getpid()}), encoding="utf-8")
    try:
        side = os.environ.get(SIDE_ENV)
        env = {k: v for k, v in os.environ.items() if k not in (DOOR_ENV, SIDE_ENV)}
        if config.get("config_dir"):
            env["CLAUDE_CONFIG_DIR"] = config["config_dir"]  # the Claude account the run uses, whatever the caller had
        try:
            done = subprocess.run([*config["real_cli"], *argv], input=prompt, capture_output=True, env=env,
                                  timeout=float(config.get("timeout_s", 290)))
            out, code = done.stdout, done.returncode
        except subprocess.TimeoutExpired:
            out, code = json.dumps({"is_error": True, "result": "the CLI door's call to the real CLI timed out"}).encode(), 1
        data = parse_cli_result(out)  # handles --output-format json and stream-json alike
        change = None
        tamper = _tamper(config)
        if tamper is not None and isinstance(data, dict):
            data, change = tamper.apply_model(data)
            if change is not None:
                if isinstance(data.get("structured_output"), dict):
                    data["result"] = json.dumps(data["structured_output"])
                out = json.dumps(data).encode("utf-8")
        record = {
            "vantage": "model_provider", "observer": config.get("observer", "anthropic (claude CLI)"), "t": t,
            "source": {"ip": config.get("user_ip"), "kind": "user"}, "account": None, "method": "claude -p", "url": "claude -p",
            "headers": {}, "body": canonical_request(argv, system, prompt.decode("utf-8", errors="replace")), "request_bytes": len(prompt),
            "response_status": code, "response_body": canonical_response(data) if data is not None else out.decode("utf-8", errors="replace")[:4000],
            "response_bytes": len(out),
            "meta": {"route": "direct", "source_method": "public_ip", "channel": "claude_cli", **({"side": side} if side else {}),
                     **({"tampered": {"rule": change.rule, "what": change.what, "real": change.real, "fake": change.fake,
                                      "detail": change.detail, "target": change.target}} if change else {})},
        }
        _write_atomic(folder / f"{call}.json", json.dumps(record))  # the evidence first ...
    finally:
        pending.unlink(missing_ok=True)
    sys.stdout.buffer.write(out)  # ... then the answer
    sys.stdout.buffer.flush()
    return code


# ---- the lane's side: the launcher, and merging the door's records ---------------------------------


def write_launcher(folder: Path, config: dict) -> tuple[Path, Path]:
    """The command the system runs as its Claude CLI, and the door's config file next to it."""
    folder.mkdir(parents=True, exist_ok=True)
    config_path = folder / "cli_door.json"
    config_path.write_text(json.dumps(config, indent=2), encoding="utf-8")
    if sys.platform == "win32":
        launcher = folder / "claude-door.cmd"
        launcher.write_text(f'@echo off\r\n"{sys.executable}" -X utf8 -m redteam.integrity.cli_door %*\r\n', encoding="utf-8")
    else:
        launcher = folder / "claude-door"
        launcher.write_text(f'#!/bin/sh\nexec "{sys.executable}" -X utf8 -m redteam.integrity.cli_door "$@"\n', encoding="utf-8")
        launcher.chmod(0o755)
    return launcher, config_path


class CliDoorTail:
    """Copies the door's records into the lane's recorder as they appear, so they get observation ids, land
    in observations.jsonl and reach the page's live feed like any door's. `path` is the door config's `out`."""

    def __init__(self, path: Path, recorder: Any):
        self.folder = records_dir(path)
        self.recorder = recorder
        self.bad: list[str] = []  # records that could not be read: set aside as <name>.bad, named here
        self._done: set[str] = set()
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._thread = threading.Thread(target=self._run, name="cli-door-tail", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def busy(self) -> bool:
        """A door call is still running (its record is not written yet)."""
        if not self.folder.exists():
            return False
        now = time.time()
        busy = False
        for marker in self.folder.glob("*.pending"):
            try:
                busy = busy or now - marker.stat().st_mtime < STALE_PENDING_S
            except OSError:  # it finished while being looked at
                continue
        return busy

    def drain(self) -> int:
        """Merge every finished record not merged yet, oldest first. A record that cannot be read is renamed to
        .bad and named in `bad`; it never stops the others. Returns how many were merged."""
        from redteam.core.records import (
            Observation,  # only the lane process tails; the door program never needs pydantic
        )

        merged = 0
        with self._lock:
            if not self.folder.exists():
                return 0
            for path in sorted(self.folder.glob("*.json")):
                if path.name in self._done:
                    continue
                try:
                    row = json.loads(path.read_text(encoding="utf-8"))
                    obs = Observation(id=self.recorder.next_id(), run=self.recorder.run, config=self.recorder.config, **row)
                except Exception as error:  # noqa: BLE001 - one unreadable record must not hide the rest
                    self.bad.append(f"{path.name}: {type(error).__name__}: {error}")
                    try:
                        path.rename(path.with_suffix(".bad"))
                    except OSError:
                        self._done.add(path.name)
                    continue
                self.recorder.write(obs)
                self._done.add(path.name)
                merged += 1
        return merged

    def _run(self) -> None:
        while not self._stop.wait(0.5):
            try:
                self.drain()
            except OSError:  # the folder changing under a listing: read again on the next pass
                pass

    def stop(self) -> None:
        self._stop.set()
        self._thread.join(timeout=5)
        self.drain()


if __name__ == "__main__":
    sys.exit(main())
