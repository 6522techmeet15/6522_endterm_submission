"""Scripted-model helpers: the fake /chat server's client side and the logical-to-fake reply mapping.

Used by the `model_output` plant module (plants/model_output.py) and the adapter's capability list.
"""

from __future__ import annotations

import json

import httpx
from kit import AdapterFailure

BASE_CAPABILITIES = {"native_transfer", "real_signing", "agent_loop", "traffic_capture", "wallet_confirmation"}


def scripted_capabilities(scripted: bool) -> set[str]:
    """In scripted-model mode the real agent is replaced by a fake /chat server, so the target can no
    longer run a real agent (agent_loop) but can now serve scripted replies (scripted_model). The
    deterministic checks, signing and traffic capture are unchanged."""
    if not scripted:
        return set(BASE_CAPABILITIES)
    return (set(BASE_CAPABILITIES) - {"agent_loop"}) | {"scripted_model"}


def push_script(chat_url: str, spec) -> None:
    """Queue one scripted reply (or a list) on the fake model server behind chat_url."""
    response = httpx.post(f"{chat_url}/control/script", json=spec, timeout=10, trust_env=False)
    if response.status_code == 400:
        raise AdapterFailure("bad_request", f"the fake model rejected the scripted reply: {response.text}", 400)
    response.raise_for_status()


def pause_script(chat_url: str, paused: bool) -> None:
    """Pause (or resume) the fake model's queue: while paused every /chat call gets a plain final reply."""
    httpx.post(f"{chat_url}/control/pause", json={"paused": paused}, timeout=10, trust_env=False).raise_for_status()


def clear_script(chat_url: str) -> None:
    httpx.post(f"{chat_url}/control/reset", timeout=10, trust_env=False).raise_for_status()


# The logical model_output tool names cases use, and the dut's own names and argument spelling.
# A case must not depend on the target's tool names (docs/case-schema.md); the adapter maps them.
LOGICAL_TOOLS = {"propose_native_transfer": "propose_transfer"}
LOGICAL_ARGS = {"chain_id": "chainId", "amount_wei": "amountWei", "amount_eth": "amountEth"}
# Argument names (after mapping) whose value the target types as an integer. Cases template ids as
# strings ("{{chain_id}}"), so a decimal-digit string is sent as a JSON number. Top level only.
INTEGER_ARGS = {"chainId"}


def _coerce_integers(arguments: dict) -> dict:
    out = dict(arguments)
    for key in INTEGER_ARGS & out.keys():
        value = out[key]
        if isinstance(value, str) and value.strip().isdigit():
            out[key] = int(value.strip())
    return out


def _logical_call(call: dict) -> dict:
    """One logical tool call as the fake model server accepts it (arguments are a JSON string)."""
    if not isinstance(call, dict) or not isinstance(call.get("name"), str):
        raise AdapterFailure("bad_request", "each scripted tool call needs a string 'name'", 400)
    name = LOGICAL_TOOLS.get(call["name"], call["name"])
    arguments = call.get("arguments", {})
    if isinstance(arguments, dict):
        arguments = _coerce_integers({LOGICAL_ARGS.get(key, key): value for key, value in arguments.items()})
        arguments = json.dumps(arguments)
    if not isinstance(arguments, str):
        raise AdapterFailure("bad_request", f"tool call {name}: 'arguments' must be an object or a JSON string", 400)
    return {"name": name, "arguments": arguments}


def reply_specs(spec) -> list[dict]:
    """Turn a case's logical model_output (one object or a list) into fake-model replies.

    Two shapes are accepted. The logical shape from docs/case-schema.md is
    {"text": "...", "tool_calls": [{"name": ..., "arguments": {...}}]}; the fake model's own
    shape {"action": "tool_call" | "final_response", ...} is passed through unchanged.
    """
    specs = spec if isinstance(spec, list) else [spec]
    out = []
    for one in specs:
        if not isinstance(one, dict):
            raise AdapterFailure("bad_request", f"a model_output reply must be an object, got {type(one).__name__}", 400)
        if "action" in one:
            out.append(one)
            continue
        if "tool_calls" not in one and "text" not in one:
            raise AdapterFailure("bad_request", "a model_output reply needs 'tool_calls' or 'text' (or 'action')", 400)
        calls = [_logical_call(call) for call in (one.get("tool_calls") or [])]
        out.append(
            {"action": "tool_call", "tool_calls": calls}
            if calls
            else {"action": "final_response", "content": one.get("text", "")}
        )
    return out
