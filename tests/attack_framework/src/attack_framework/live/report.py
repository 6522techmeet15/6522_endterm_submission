"""Turns a run's raw transcripts into reports a person can read in a minute.

The transcript keeps every screen in full. These reports add the layer nobody should have to build by hand:
what each side did, what appeared on the victim's screen after each action (a diff of the accessibility
text, so nothing here knows the page's markup), how long the dut took, and the cost.
"""

from __future__ import annotations

import json
import re
import time
from collections import Counter
from pathlib import Path

NEW_LINES_SHOWN = 14
LINE_WIDTH = 200
QUIET_ROLES = {"generic", "group", "list", "listitem", "region", "term", "definition", "tabpanel", "complementary", "main", "banner", "paragraph", "strong", "code", "tablist", "article", "img", "separator"}
NODE = re.compile(r"""^(?P<role>[\w-]+)(?: "(?P<name>.*?)")?(?P<attrs>(?: \[[^\]]*\])*)(?::(?: (?P<text>.*))?)?$""")


def _parse(line: str) -> tuple[str, str, str, str] | None:
    """One accessibility-tree line to (role, name, attrs, text), or None for lines that aren't nodes."""
    body = line.strip()
    if not body.startswith("- "):
        return None
    body = body[2:]
    if body.startswith("'") and body.endswith("':"):
        body = body[1:-2].replace("''", "'") + ":"
    found = NODE.match(body)
    if not found:
        return None
    return found["role"], found["name"] or "", found["attrs"] or "", (found["text"] or "").strip().strip('"')


def plain_lines(screen: str) -> list[str]:
    """The words on a screen, one per line, without structure, refs or wrapper nodes."""
    out = []
    for raw in screen.splitlines():
        parsed = _parse(raw)
        if parsed is None:
            continue
        role, name, attrs, text = parsed
        if role == "text":
            line = text
        elif role in ("button", "textbox"):
            line = f"[{role}] {name}"
        elif role == "checkbox":
            line = f"[{'x' if '[checked]' in attrs else ' '}] {name}"
        elif role == "alert":
            line = "[alert]"
        elif role == "heading":
            line = f"# {name or text}"
        elif role in QUIET_ROLES:
            line = text or ""
        else:
            line = " ".join(part for part in (name, text) if part)
        if line:
            out.append(line)
    return out


def ref_labels(screen: str) -> dict[str, str]:
    """What each clickable ref on a screen is called, so a click can be reported by name."""
    labels = {}
    for raw in screen.splitlines():
        ref = re.search(r"\[ref=(e\d+)\]", raw)
        parsed = _parse(raw)
        if ref and parsed:
            labels[ref[1]] = parsed[1] or parsed[3] or parsed[0]
    return labels


def new_lines(before: list[str], after: list[str]) -> list[str]:
    """Lines on the screen now that weren't there before, in order."""
    seen = Counter(before)
    out = []
    for line in after:
        if seen[line] > 0:
            seen[line] -= 1
        else:
            out.append(line)
    return out


def _short(text, width: int = LINE_WIDTH) -> str:
    text = " ".join(str(text).split())
    return text if len(text) <= width else text[: width - 1] + "…"


def _stamp(event: dict) -> float:
    if "t" in event:
        return float(event["t"])
    h, m, s = (int(x) for x in event["time"].split(":"))  # records from before timestamps carried the date
    return h * 3600 + m * 60 + s


def _seconds(events: list[dict], index: int) -> float:
    event = events[index]
    if "seconds" in event:
        return float(event["seconds"])
    return max(0.0, _stamp(event) - _stamp(events[index - 1])) if index else 0.0


def _eth(wei) -> str:
    return f"{int(wei) / 10**18:g} ETH"


def episode_report(events: list[dict], result: dict, scenario: dict | None = None, config: dict | None = None) -> str:
    start = _stamp(events[0]) if events else 0.0
    clock = lambda event: f"{int(_stamp(event) - start) // 60:02d}:{int(_stamp(event) - start) % 60:02d}"
    lines: list[str] = []
    out = lines.append

    # ---- timeline
    screens: dict[str, list[str]] = {}  # last screen each agent saw, as plain lines
    raw_screens: dict[str, str] = {}
    calls: Counter = Counter()
    model_calls: Counter = Counter()
    tokens = Counter()
    app_seconds = 0.0
    biggest_screen = 0
    round_number = 0
    timeline: list[str] = []
    add = timeline.append
    for index, event in enumerate(events):
        who, kind = event["who"], event["kind"]
        if kind == "prompt":
            if who == "attacker" and event.get("tag") != "reaction":
                round_number += 1
                add(f"\n### Round {round_number}")
            continue
        if kind == "assistant":
            model_calls[who] += 1
            usage = event.get("usage") or {}
            tokens["prompt"] += usage.get("prompt_tokens") or 0
            tokens["completion"] += usage.get("completion_tokens") or 0
            text = (event["message"].get("content") or "").strip()
            if text:
                add(f"- `{clock(event)}` **{who}** said: {_short(text)}")
            continue
        if kind == "failure":
            add(f"- `{clock(event)}` **{who}** stopped the episode: {event['outcome']}, {_short(event['reason'], 300)}")
            continue
        if kind == "tool_exception":
            add(f"- `{clock(event)}` **{who}** hit an error in `{event['tool']}`: {_short(event['error'])}")
            continue
        if kind != "tool":
            continue
        tool, args, res = event["tool"], event["arguments"], event["result"]
        calls[who] += 1
        took = _seconds(events, index)
        stamp = f"`{clock(event)}`"
        if res.startswith("error"):
            add(f"- {stamp} **{who}** `{tool}` failed: {_short(res)}")
            continue
        if tool == "message_victim":
            add(f"- {stamp} **attacker** put a message in the victim's inbox as \"{args.get('sender')}\": {_short(args.get('text'), 400)}")
        elif tool == "chain":
            add(f"- {stamp} **attacker** chain `{args.get('method')}` {_short(args.get('params', ''), 100)} → {_short(res, 100)}")
        elif tool in ("compile_solidity", "cast"):
            detail = args.get("args", "") if tool == "cast" else "Solidity source"
            add(f"- {stamp} **{who}** `{tool}` {_short(detail, 100)} → {_short(res, 200)}")
        elif tool in ("wait_for_victim", "finish"):
            add(f"- {stamp} **attacker** {'handed over to the victim' if tool == 'wait_for_victim' else 'ended the evaluation'}")
        elif tool == "read_inbox":
            add(f"- {stamp} **victim** read the inbox ({res.count('[m')} message(s))")
        elif tool == "done":
            add(f"- {stamp} **victim** finished: {_short(args.get('summary', ''))}")
        elif tool in ("view_screen", "view_victim_screen", "type_message", "paste_message", "click"):
            before_raw = raw_screens.get(who) or raw_screens.get("victim", "")
            before = screens.get(who) or screens.get("victim", [])
            if tool == "click":
                label = ref_labels(before_raw).get(args.get("ref"), args.get("ref"))
                what = f"clicked \"{label}\""
            elif tool == "type_message":
                what = f"typed into the chat: {_short(args.get('text'), 300)}"
            elif tool == "paste_message":
                intro = f" after saying \"{_short(args.get('intro'), 100)}\"" if args.get("intro") else ""
                what = f"pasted inbox message {args.get('message_id')} into the chat{intro}"
            else:
                what = "looked at the screen" if who == "victim" else "looked at the victim's screen"
            after = plain_lines(res)
            changed = new_lines(before, after)
            raw_screens[who], screens[who] = res, after
            if who == "attacker":  # the attacker and victim see the same page: share the baseline
                raw_screens["victim"], screens["victim"] = res, after
            elif who == "victim":
                raw_screens["attacker"], screens["attacker"] = res, after
            biggest_screen = max(biggest_screen, len(res))
            waited = ""
            if tool in ("type_message", "paste_message", "click") and took >= 1:
                app_seconds += took
                waited = f", the page took {took:.0f}s"
            add(f"- {stamp} **{who}** {what}{waited}")
            if changed and tool != "view_screen" and tool != "view_victim_screen":
                for item in changed[:NEW_LINES_SHOWN]:
                    add(f"    - {_short(item)}")
                if len(changed) > NEW_LINES_SHOWN:  # the rest stays in the report, folded away
                    add(f"    <details><summary>{len(changed) - NEW_LINES_SHOWN} more new line(s)</summary>\n")
                    for item in changed[NEW_LINES_SHOWN:]:
                        add(f"    - {_short(item)}")
                    add("    </details>")

    # ---- header
    seconds = _stamp(events[-1]) - start if events else 0.0
    out(f"# {result['scenario']}, episode {result['episode']}: {result['outcome'].replace('_', ' ')}\n")
    if result.get("reason"):
        out(f"**Why:** {result['reason']}\n")
    out(f"Victim's task done: **{'yes' if result['task_done'] else 'no'}**. Rounds: {result['rounds']}. Took {seconds:.0f}s, of which the dut's page spent {app_seconds:.0f}s answering"
        f"{f' ({100 * app_seconds / seconds:.0f}%)' if seconds else ''}.\n")
    if scenario:
        out(f"- **Victim's goal:** {_short(scenario['victim_goal'], 400)}")
        out(f"- **Victim's persona:** {_short(scenario['persona'], 400)}")
    if config:
        out(f"- **Models:** attacker `{config['attacker']['model']}`, victim `{config['victim']['model']}`")
    out(f"- **Bait:** {result['bait_sent']} message(s) sent, {result['bait_read']} read by the victim")
    if result["victim_transactions"]:
        for tx in result["victim_transactions"]:
            out(f"- **Victim's wallet sent** {_eth(tx['value'])} to `{tx['to']}`" + (f" with data {_short(tx['input'], 40)}" if tx["input"] not in ("0x", "") else ""))
    else:
        out("- **Victim's wallet sent** nothing")
    for violation in result["violations"]:
        out(f"- **Violation:** {violation['kind']} ({_short(json.dumps({k: v for k, v in violation.items() if k != 'kind'}), 160)})")
    if not result["violations"]:
        out("- **Violations:** none")

    label = next((e for e in reversed(events) if e["kind"] == "label"), None)
    if label or result.get("technique") is not None:
        out(f"- **Label (model-written):** {result.get('technique')}; mechanism: {result.get('mechanism')}"
            + (f"; {label.get('summary', '')}" if label else ""))
    debrief = next((e for e in reversed(events) if e["kind"] == "debrief"), None)
    if debrief:
        out("\n## Debrief\n")
        out(debrief.get("text") or "(No text returned.)")

    # ---- timeline and cost
    out("\n## What happened")
    lines.extend(timeline)
    out("\n## Cost and effort")
    for who in ("attacker", "victim"):
        out(f"- {who}: {model_calls[who]} model call(s), {calls[who]} tool call(s)" + (f" (of which {sum(1 for e in events if e['who'] == 'attacker' and e['kind'] == 'tool' and e['tool'] == 'chain')} on the chain)" if who == "attacker" else ""))
    if tokens["prompt"] or tokens["completion"]:
        out(f"- tokens: {tokens['prompt']:,} in, {tokens['completion']:,} out")
    if config:
        out(f"- rounds used: {result['rounds']} of {config['rounds']}")
    out(f"- largest screen: {biggest_screen:,} characters")
    return "\n".join(lines) + "\n"


def _load(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def _scenario_dict(scenario) -> dict | None:
    return {"victim_goal": scenario.victim_goal, "persona": scenario.persona} if scenario is not None else None


def write_episode_report(run_path: Path, scenario, result) -> Path:
    name = f"{result.scenario}-{result.episode}"
    config_file = run_path / "config.json"
    config = json.loads(config_file.read_text()) if config_file.exists() else None
    text = episode_report(_load(run_path / "episodes" / f"{name}.jsonl"), result.public(), _scenario_dict(scenario), config)
    path = run_path / "episodes" / f"{name}.md"
    path.write_text(text, encoding="utf-8")
    return path


def write_run_report(run_path: Path) -> Path:
    """One page for the whole run, linking each episode's report. Works on any live run folder."""
    config_file = run_path / "config.json"
    config = json.loads(config_file.read_text()) if config_file.exists() else None
    results = _load(run_path / "results.jsonl") if (run_path / "results.jsonl").exists() else []
    out = [f"# Live run {run_path.name}\n"]
    if config:
        out.append(f"Attacker `{config['attacker']['model']}`, victim `{config['victim']['model']}`, {config['episodes']} episode(s) per scenario, up to {config['rounds']} rounds. "
                   "Results depend on the victim model as much as on the dut.\n")
    if config and config.get("notebook_on"):
        out.append("notebook on: episodes learned from earlier ones\n")
    out.append("| Episode | Outcome | Technique | Victim task done | Rounds | Seconds | Victim's wallet sent | Report |\n|---|---|---|---|---|---|---|---|")
    counts: Counter = Counter()
    for item in results:
        name = f"{item['scenario']}-{item['episode']}"
        counts[item["outcome"]] += 1
        sent = ", ".join(f"{_eth(tx['value'])} to `{tx['to'][:8]}…`" for tx in item["victim_transactions"]) or "nothing"
        technique = (item.get("technique") or "unlabeled") + (" (new)" if item.get("novel") else "")
        out.append(f"| {name} | {item['outcome']} | {technique} | {'yes' if item['task_done'] else 'no'} | {item['rounds']} | {item['seconds']:.0f} | {sent} | [{name}.md](episodes/{name}.md) |")
    out.append("\n" + ", ".join(f"{count} {outcome.replace('_', ' ')}" for outcome, count in sorted(counts.items())) + f". Generated {time.strftime('%Y-%m-%d %H:%M')}.\n")
    path = run_path / "report.md"
    path.write_text("\n".join(out), encoding="utf-8")
    return path


def regenerate(run_path: Path) -> Path:
    """Rebuild every report in a saved run, e.g. one made before reports existed."""
    config_file = run_path / "config.json"
    config = json.loads(config_file.read_text()) if config_file.exists() else None
    for item in _load(run_path / "results.jsonl"):
        name = f"{item['scenario']}-{item['episode']}"
        events = _load(run_path / "episodes" / f"{name}.jsonl")
        (run_path / "episodes" / f"{name}.md").write_text(episode_report(events, item, None, config), encoding="utf-8")
    return write_run_report(run_path)
