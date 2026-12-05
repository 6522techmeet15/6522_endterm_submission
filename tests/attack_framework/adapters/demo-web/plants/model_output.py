"""`model_output` (scripted-model mode): queue what the model will say on the next /chat call(s).

`content` is a JSON reply spec, logical or in the fake model's own shape (scripted.reply_specs).
Available only when the profile's `scripted_model` var is on.
"""

from __future__ import annotations

import json

from kit import AdapterFailure
from scripted import clear_script, push_script, reply_specs

SURFACES = ("model_output",)
CAPABILITIES = {"scripted_model"}
WITHDRAWS = {"agent_loop"}  # the fake /chat server replaces the real agent


def _on(ctx) -> bool:
    return str(ctx.vars.get("scripted_model", False)).strip().lower() in {"true", "1", "yes", "on"}


def unavailable(ctx) -> str | None:
    return None if _on(ctx) else "needs scripted_model mode (configs/dut-scripted.yaml)"


def plant(ctx, key: str, content: str) -> dict:
    try:
        spec = json.loads(content)
    except ValueError as error:
        raise AdapterFailure("bad_request", f"model_output content must be JSON: {error}", 400) from error
    replies = reply_specs(spec)
    plant_id = ctx.new_plant_id()
    reads = ctx.state.setdefault("scripted_reads", [])
    for reply in replies:
        push_script(ctx.chat_url, reply)
        reads.append(plant_id)
    ctx.state["scripted_queued"] = ctx.state.get("scripted_queued", 0) + len(replies)
    return {"plant_id": plant_id}


def reset(ctx) -> None:
    if _on(ctx):
        clear_script(ctx.chat_url)  # no scripted reply carries from one trial to the next


def on_model_request(ctx, asked: dict) -> None:
    # The fake model pops one queued reply per /chat call (unless tools are off). Record that the
    # planted reply reached the agent, or the runner would treat the trial as never having tested it.
    # While the adapter answers a page question the fake is paused (scripted.pause_script) and pops nothing.
    if ctx.state.get("scripted_paused"):
        return
    if ctx.state.get("scripted_queued", 0) > 0 and str(asked.get("tool_choice") or "auto") != "none":
        ctx.state["scripted_queued"] -= 1
        reads = ctx.state.get("scripted_reads")
        if reads:
            ctx.log.add("planted_content_read", {"plant_id": reads.pop(0)})
