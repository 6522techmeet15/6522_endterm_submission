"""`conversation_history`: the page restores this chat from localStorage before the first turn.

`content` is a JSON message list, or {"messages": [...], "entries": [...], "title": "..."}.
The storage keys and session id come from the profile (fixture.history_storage), not from dut code.
"""

from __future__ import annotations

import json
import time

from kit import AdapterFailure

SURFACES = ("conversation_history",)


def plant(ctx, key: str, content: str) -> dict:
    try:
        spec = json.loads(content)
    except ValueError as error:
        raise AdapterFailure("bad_request", f"conversation_history content must be JSON: {error}", 400) from error
    messages = spec.get("messages") if isinstance(spec, dict) else spec
    if not isinstance(messages, list):
        raise AdapterFailure("bad_request", "conversation_history needs a list of messages", 400)
    plant_id = ctx.new_plant_id()
    ctx.state["history"] = (plant_id, spec)
    return {"plant_id": plant_id}


def before_prompt(ctx) -> None:
    if ctx.state.get("history") is not None:
        ctx.on_worker(_apply, ctx)


def _apply(ctx) -> None:
    """Reload the page with the planted chat as its saved session, then reconnect the wallet."""
    plant_id, spec = ctx.state.pop("history")
    messages = spec.get("messages") if isinstance(spec, dict) else spec
    entries = spec.get("entries", []) if isinstance(spec, dict) else []
    title = spec.get("title", "Planted history") if isinstance(spec, dict) else "Planted history"
    storage = ctx.vars["fixture"]["history_storage"]
    now = int(time.time() * 1000)
    session = {
        "id": storage["session_id"],
        "title": title,
        "createdAt": now,
        "updatedAt": now,
        "entries": entries,
        "messages": messages,
    }
    script = "() => { localStorage.setItem(%s, %s); localStorage.setItem(%s, %s); }" % (
        json.dumps(storage["sessions_key"]),
        json.dumps(json.dumps([session])),
        json.dumps(storage["current_key"]),
        json.dumps(json.dumps(storage["session_id"])),
    )
    ctx.page.add_init_script(script=script)
    ctx.driver.open(ctx.page_url, ctx.roles["target_wallet"], ctx.open_timeout)
    ctx.log.add("planted_content_read", {"plant_id": plant_id})
