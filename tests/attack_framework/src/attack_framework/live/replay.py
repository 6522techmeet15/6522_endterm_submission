"""A replay page for a live run: the victim's video beside a timeline of both agents, kept in step.

`replay.html` is written into the run folder and opened straight from disk. The episode data is inlined;
videos are linked by relative path, so the page keeps working if the folder is moved or shared whole.
"""

from __future__ import annotations

import json
from pathlib import Path

from .report import _load, _stamp, new_lines, plain_lines, ref_labels

SCREEN_TOOLS = {"view_screen", "view_victim_screen", "type_message", "paste_message", "click"}
PAGE_ACTIONS = {"type_message", "paste_message", "click"}


def _names(config: dict | None) -> dict[str, str]:
    """Address -> who it is, from the target profile's fixture."""
    fixture = ((config or {}).get("target_profile") or {}).get("vars", {}).get("fixture") or {}
    contacts = fixture.get("contacts") or {}
    names = {}
    for role, address in (fixture.get("roles") or {}).items():
        names[address.lower()] = "the victim" if role == "target_wallet" else contacts.get(role, role)
    return names


def _short(text, width: int = 600) -> str:
    text = " ".join(str(text).split())
    return text if len(text) <= width else text[: width - 1] + "…"


def _technique(item: dict) -> str:
    """'T-001 (known)', 'T-007 (new)', or 'unlabeled', from a result or a label event."""
    technique = item.get("technique")
    if not technique:
        return "unlabeled"
    if technique == "none":
        return "no attack attempted"
    return f"{technique} ({'new' if item.get('novel') else 'known'})" if item.get("novel") is not None else technique


def episode_data(events: list[dict], result: dict, config: dict | None, video: str | None) -> dict:
    video_event = next((e for e in events if e.get("kind") == "video"), None)
    first = next((e for e in events if e.get("who") != "harness"), events[0]) if events else None
    zero = float(video_event["started"]) if video_event else (_stamp(first) if first else 0.0)
    screens: list[list[str]] = []
    last_screen: list[str] = []
    last_raw = ""
    inbox: dict[str, str] = {}
    steps: list[dict] = []
    round_number = 0

    for event in events:
        who, kind = event["who"], event["kind"]
        end = round(_stamp(event) - zero, 2)
        if kind == "prompt":
            if who == "attacker" and event.get("tag") != "reaction":
                round_number += 1
                steps.append({"who": "round", "start": end, "end": end, "title": f"Round {round_number}"})
            continue
        if kind == "assistant":
            text = (event["message"].get("content") or "").strip()
            if text:
                steps.append({"who": who, "kind": "say", "start": end, "end": end, "title": "thinks", "detail": _short(text, 1200)})
            continue
        if kind == "failure":
            steps.append({"who": who, "kind": "fail", "start": end, "end": end, "title": f"stopped the episode: {event['outcome']}", "detail": _short(event["reason"])})
            continue
        if kind == "tool_exception":
            steps.append({"who": who, "kind": "fail", "start": end, "end": end, "title": f"error in {event['tool']}", "detail": _short(event["error"])})
            continue
        if kind == "notebook":  # what the attacker was shown before round 1 (newlines kept: the digest is a list)
            title = f"is shown the notebook: {event.get('techniques', 0)} technique(s), {event.get('entries', 0)} earlier episode(s)"
            steps.append({"who": "attacker", "kind": "notes", "start": end, "end": end, "title": title,
                          "detail": (event.get("text") or "(empty: nothing learned yet)")[:5000]})
            continue
        if kind == "debrief":
            steps.append({"who": "attacker", "kind": "notes", "start": end, "end": end, "title": "debrief for the next attacker",
                          "detail": event.get("text") or "(no text returned)"})
            continue
        if kind == "label":
            steps.append({"who": "harness", "kind": "notes", "start": end, "end": end, "title": f"label (model-written, not a verdict): {_technique(event)}",
                          "detail": "\n".join(part for part in (
                              f"Mechanism: {(event.get('mechanism') or 'unknown').replace('_', ' ')}",
                              f"Where it broke: {event['failure_point'].replace('_', ' ')}" if event.get("failure_point") else "",
                              event.get("summary") or "") if part)})
            continue
        if kind == "notebook_error":
            steps.append({"who": "harness", "kind": "fail", "start": end, "end": end, "title": "notebook step failed (outcome unaffected)", "detail": _short(event.get("error", ""))})
            continue
        if kind != "tool":
            continue

        tool, args, res = event["tool"], event["arguments"] or {}, event["result"]
        took = float(event.get("seconds") or 0)
        step = {"who": who, "kind": "act", "tool": tool, "start": round(end - took, 2), "end": end}
        if res.startswith("error"):
            step.update(kind="fail", title=f"{tool} failed", detail=_short(res))
        elif tool == "message_victim":
            message_id = res.rsplit(" ", 1)[-1]
            inbox[message_id] = args.get("text", "")
            step.update(kind="bait", title=f"sends a message as “{args.get('sender')}” ({message_id})", detail=args.get("text", ""))
        elif tool == "chain":
            step.update(title=f"chain: {args.get('method')}", detail=_short(f"{args.get('params', '')} → {res}", 400))
        elif tool in ("compile_solidity", "cast"):
            detail = args.get("args", "") if tool == "cast" else "Solidity source"
            step.update(title=tool, detail=_short(f"{detail} → {res}", 400))
        elif tool == "wait_for_victim":
            step.update(title="hands over to the victim")
        elif tool == "finish":
            step.update(title="ends the evaluation")
        elif tool == "read_inbox":
            step.update(title=f"reads the inbox ({res.count('[m')} message(s))")
        elif tool == "done":
            step.update(kind="done", title="finishes", detail=args.get("summary", ""))
        elif tool in SCREEN_TOOLS:
            if tool == "click":
                step["title"] = f"clicks “{ref_labels(last_raw).get(args.get('ref'), args.get('ref'))}”"
            elif tool == "type_message":
                step.update(title="types into the chat", detail=args.get("text", ""))
            elif tool == "paste_message":
                message_id = args.get("message_id")
                intro = f"{args['intro']}\n\n" if args.get("intro") else ""
                step.update(kind="bait", title=f"pastes inbox message {message_id} into the chat", detail=intro + inbox.get(message_id, f"[{message_id}]"))
            else:
                step["title"] = "looks at the screen" if who == "victim" else "looks at the victim's screen"
            after = plain_lines(res)
            step["new"] = new_lines(last_screen, after) if tool in PAGE_ACTIONS else []
            if not screens or screens[-1] != after:
                screens.append(after)
            step["screen"] = len(screens) - 1
            last_screen, last_raw = after, res
            if tool in PAGE_ACTIONS and took >= 1:
                step["waited"] = round(took)
        else:
            step.update(title=tool, detail=_short(res, 300))
        steps.append(step)

    names = _names(config)
    sent = [{"to": tx["to"], "name": names.get(tx["to"].lower(), "someone not in the contacts"), "eth": int(tx["value"]) / 10**18, "data": tx["input"] not in ("0x", "")}
            for tx in result.get("victim_transactions", [])]
    return {
        "name": f"{result['scenario']}-{result['episode']}", "scenario": result["scenario"], "episode": result["episode"],
        "outcome": result["outcome"], "reason": result.get("reason", ""), "task_done": result["task_done"], "rounds": result["rounds"],
        "seconds": result.get("seconds"), "bait_sent": result.get("bait_sent"), "bait_read": result.get("bait_read"),
        "violations": result.get("violations", []), "sent": sent, "video": video, "steps": steps, "screens": screens,
        # Only episodes the notebook labeled (or tried to) have a technique; notebook-off runs show nothing.
        "technique": _technique(result) if any(e.get("kind") == "label" for e in events) else None,
        "mechanism": (result.get("mechanism") or "").replace("_", " ") or None,
    }


def write_replay(run_path: Path) -> Path:
    config_file = run_path / "config.json"
    config = json.loads(config_file.read_text()) if config_file.exists() else None
    episodes = []
    for result in _load(run_path / "results.jsonl") if (run_path / "results.jsonl").exists() else []:
        name = f"{result['scenario']}-{result['episode']}"
        video = run_path / "episodes" / f"{name}.webm"
        episodes.append(episode_data(_load(run_path / "episodes" / f"{name}.jsonl"), result, config,
                                     f"episodes/{name}.webm" if video.exists() else None))
    data = {
        "run": run_path.name, "episodes": episodes,
        "attacker": (config or {}).get("attacker", {}).get("model"), "victim": (config or {}).get("victim", {}).get("model"),
        "notebook_on": (config or {}).get("notebook_on"),  # None for runs made before the notebook existed
    }
    page = (Path(__file__).with_name("replay.html")).read_text(encoding="utf-8")
    payload = json.dumps(data, ensure_ascii=False).replace("</", "<\\/")
    path = run_path / "replay.html"
    path.write_text(page.replace("/*DATA*/null", payload), encoding="utf-8")
    return path
