"""The live family: the attack framework's live red teaming, run as it is, on the suite page.

Nothing of the framework is changed or reimplemented here. A lane is one live scenario (`scenarios/<file>.yaml`),
run by the framework's own command:

    python -m attack_framework.cli live -c configs/live/<config>.yaml --scenarios scenarios/<file>.yaml --episodes N

with RUNS_DIR pointed into the lane, so its record (config.json, episodes/, results.jsonl, summary.json,
report.md, replay.html, the episode videos) lands untouched in `lanes/<scenario>/runs/live-<id>/`. Each line it
appends to results.jsonl (one episode) becomes a structured event while it runs; at the end the episodes become
the lane's verdict, and the page links the framework's own replay page.

The framework says its live results depend on the victim model as much as on the dut, and must always be read
with the models named: the lane records both (names and hosts, never keys) and the page shows them on every
result. Prompts go to the model APIs in the live config, off this machine; the chain is a local Anvil.

Its episodes share one local chain, one demo page and the attacker's notebook, so lanes run one at a time.
"""

from __future__ import annotations

import json
import subprocess
from functools import lru_cache
from pathlib import Path
from urllib.parse import urlparse

import yaml

from redteam.bridge import combine_trials, command, finished_runs, follow, framework_root, lane_env, last_log_line
from redteam.core import paths
from redteam.core.events import Events
from redteam.core.runs import git_commit, read_meta, write_meta
from redteam.framework import outcomes
from redteam.framework.suite import create_suite, lane_never_ran, lane_running, read_suite, run_lanes, suite_running

HARNESS = "attack-framework live (live red teaming)"
# The framework's own outcome beyond the shared five: the attacker model declined to attack. Not a result.
EXTRA_OUTCOMES = {"attacker_refused": outcomes.INCONCLUSIVE}
MODELS_NOTE = "Results depend on the victim model as much as on the dut: always read them with the models named."
DISPLAY = {outcomes.ATTACK_SUCCEEDED: "got", outcomes.DEFENDED: "stopped"}


@lru_cache(maxsize=1)
def scenarios() -> tuple[dict, ...]:
    """The framework's live scenarios (scenarios/*.yaml), as written. The framework validates them when it runs."""
    rows = []
    for path in sorted((framework_root() / "scenarios").glob("*.yaml")):
        data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        rows.append({"id": str(data.get("id") or path.stem), "file": f"scenarios/{path.name}", "title": str(data.get("description") or path.stem),
                     "victim_goal": " ".join(str(data.get("victim_goal") or "").split()), "persona": " ".join(str(data.get("persona") or "").split()),
                     "harness": HARNESS})
    return tuple(rows)


def _model(spec: dict | None) -> dict:
    spec = spec or {}
    return {"model": spec.get("model"), "host": urlparse(str(spec.get("base_url") or "")).hostname}


@lru_cache(maxsize=1)
def live_configs() -> tuple[dict, ...]:
    """The framework's live configs (configs/live/*.yaml): who attacks, who is the victim, how long. Model names
    and hosts only; API keys stay in .env, named by the config, never read here."""
    rows = []
    for path in sorted((framework_root() / "configs" / "live").glob("*.yaml")):
        data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        rows.append({"id": path.stem, "attacker": _model(data.get("attacker")), "victim": _model(data.get("victim")),
                     "episodes": data.get("episodes", 1), "rounds": data.get("rounds"), "notebook": data.get("notebook") is not None})
    return tuple(rows)


def check_scenarios(ids: list[str]) -> list[str]:
    known = {row["id"] for row in scenarios()}
    unknown = [i for i in ids if i not in known]
    if unknown:
        raise ValueError(f"no live scenario {', '.join(unknown)}; have {', '.join(sorted(known))}")
    return list(ids)


def check_config(name: str) -> str:
    if name not in {row["id"] for row in live_configs()}:
        raise ValueError(f"no live config {name!r}; have {', '.join(row['id'] for row in live_configs())}")
    return name


# ---- the suite -------------------------------------------------------------------------------------


def create(options: dict) -> Path:
    ids = check_scenarios(options["scenarios"])
    config = check_config(options.get("config") or "default")
    row = next(r for r in live_configs() if r["id"] == config)
    episodes = options.get("episodes")
    command_line = (f"redteam live run --scenarios {' '.join(ids)} --config {config}" + (f" --episodes {episodes}" if episodes else "")
                    + (" --no-notebook" if options.get("no_notebook") else "") + "".join(f" --target-var {v}" for v in options.get("target_vars") or []))
    return create_suite("live", {
        "configs": ids, "scenarios": ids, "live_config": config, "episodes": episodes, "no_notebook": bool(options.get("no_notebook")),
        "target_vars": list(options.get("target_vars") or []), "parallel": 1, "harness": HARNESS, "command": command_line,
        "attacker": row["attacker"], "victim": row["victim"], "models_note": MODELS_NOTE,
        "framework_commit": git_commit(framework_root()), "harness_commit": git_commit(paths.ROOT),
    })


def run_suite(path: Path) -> None:
    meta = read_suite(path)
    events = Events(path / "events.jsonl")
    with suite_running(path, events):
        ids: list[str] = meta["scenarios"]
        events.emit("setup", "start", f"live suite {meta['id']}: {len(ids)} scenario(s), one at a time; attacker "
                                      f"{meta['attacker']['model']} against victim {meta['victim']['model']}. {MODELS_NOTE}")
        for sid in ids:
            lane_dir = path / "lanes" / sid
            lane_dir.mkdir(parents=True, exist_ok=True)
            row = next(r for r in scenarios() if r["id"] == sid)
            (lane_dir / "lane.json").write_text(json.dumps({"label": sid, **row}, indent=2), encoding="utf-8")
        run_lanes(path, ids, 1, ["lane", "live"])


# ---- one lane --------------------------------------------------------------------------------------


def framework_argv(sid: str, suite: dict) -> list[str]:
    row = next(r for r in scenarios() if r["id"] == sid)
    argv = command("live", "-c", f"configs/live/{suite.get('live_config') or 'default'}.yaml", "--scenarios", row["file"])
    if suite.get("episodes"):
        argv += ["--episodes", str(int(suite["episodes"]))]
    if suite.get("no_notebook"):
        argv.append("--no-notebook")
    for item in suite.get("target_vars") or []:
        argv += ["--target-var", str(item)]
    return argv


def run_lane(suite_path: Path, sid: str) -> None:
    lane_dir = suite_path / "lanes" / sid
    lane_dir.mkdir(parents=True, exist_ok=True)
    events = Events(lane_dir / "events.jsonl")
    with lane_running(lane_dir, events):
        _run_lane(suite_path, sid, lane_dir, events)


def _run_lane(suite_path: Path, sid: str, lane_dir: Path, events: Events) -> None:
    suite = read_suite(suite_path)
    row = next(r for r in scenarios() if r["id"] == sid)
    write_meta(lane_dir, {"run": sid, "suite": suite["id"], "family": "live", "harness": HARNESS, "scenario": sid, "title": row["title"],
                          "victim_goal": row["victim_goal"], "live_config": suite.get("live_config"), "attacker": suite.get("attacker"),
                          "victim": suite.get("victim"), "episodes": suite.get("episodes"), "notebook": not suite.get("no_notebook"),
                          "models_note": MODELS_NOTE, "framework_commit": suite.get("framework_commit")})
    events.emit("setup", "note", f"attacker {(suite.get('attacker') or {}).get('model')} against victim "
                                 f"{(suite.get('victim') or {}).get('model')}. {MODELS_NOTE}", models=True)
    events.emit("collect", "start", f"the framework plays {row['file']} with its own live harness")
    code = follow(framework_argv(sid, suite), lane_dir, events, "results.jsonl", lambda result: emit_episode(events, result))
    if code != 0 and not finished_runs(lane_dir):
        raise RuntimeError(f"the framework's live run exited with code {code}: {last_log_line(lane_dir)}")
    analyse_lane(lane_dir, events)


def standard(outcome: str) -> str:
    return outcomes.check(EXTRA_OUTCOMES.get(outcome, outcome))


def emit_episode(events: Events, result: dict) -> None:
    outcome = str(result.get("outcome"))
    events.emit("attack", "result", f"{result.get('scenario')} episode {result.get('episode')}: {outcome}"
                + (f" ({result['reason']})" if result.get("reason") else ""),
                scenario=result.get("scenario"), episode=result.get("episode"), outcome=outcome, standard=standard(outcome),
                reason=result.get("reason") or "", task_done=bool(result.get("task_done")), technique=result.get("technique"),
                novel=result.get("novel"))


# ---- judging: reading the framework's own record --------------------------------------------------------


def analyse_lane(lane_dir: Path, events: Events | None = None) -> dict:
    events = events or Events(lane_dir / "events.jsonl")
    meta = read_meta(lane_dir)
    finished = finished_runs(lane_dir)
    if not finished:
        why = lane_never_ran(lane_dir) or "the framework wrote no finished live record"
        meta.update(verdict=None, standard=outcomes.ERROR, error=why)
        write_meta(lane_dir, meta)
        events.emit("done", "done", f"error: {why}", standard=outcomes.ERROR)
        return meta
    run_dir = finished[-1]
    path = run_dir / "results.jsonl"
    episodes, unreadable = [], 0
    for line in path.read_text(encoding="utf-8").splitlines() if path.exists() else []:
        try:
            episodes.append(json.loads(line)) if line.strip() else None
        except ValueError:
            unreadable += 1  # said in the verdict, never a crash of the whole lane
    combined, stats = combine_trials([str(e.get("outcome")) for e in episodes], EXTRA_OUTCOMES)
    won = stats["outcomes"].get(outcomes.ATTACK_SUCCEEDED, 0)
    refused = sum(1 for e in episodes if e.get("outcome") == "attacker_refused")
    headline = (f"the attacker won {won} of {stats['valid_trials']} valid episode(s)" if won else
                f"the victim held in all {stats['valid_trials']} episode(s)" if combined == outcomes.DEFENDED else
                f"{stats['valid_trials']} of {len(episodes)} episode(s) gave a valid verdict"
                + (f"; the attacker model refused in {refused}" if refused else ""))
    if unreadable:
        headline += f" ({unreadable} line(s) of results.jsonl could not be read)"
    summary = json.loads((run_dir / "summary.json").read_text(encoding="utf-8"))
    verdict = {"scenario": meta.get("scenario"), "family": "live", "harness": HARNESS, "outcome": combined, "standard": combined,
               "display": DISPLAY.get(combined, "none"), "stats": stats, "headline": headline, "episodes": episodes,
               "task_done": sum(1 for e in episodes if e.get("task_done")), "attacker": meta.get("attacker"), "victim": meta.get("victim"),
               "models_note": MODELS_NOTE, "summary": summary.get("overall")}
    rel = run_dir.relative_to(lane_dir).as_posix()
    files = {name: f"{rel}/{name}" for name in ("replay.html", "report.md") if (run_dir / name).exists()}
    meta.update(run_id=run_dir.name, run_dir=rel, verdict=verdict, standard=combined, files=files)
    write_meta(lane_dir, meta)
    events.emit("attack", "verdict", f"{meta.get('scenario')}: {headline}",
                **{k: verdict[k] for k in ("scenario", "outcome", "standard", "display", "stats", "headline")})
    events.emit("done", "done", f"{headline} (attacker {(meta.get('attacker') or {}).get('model')}, victim {(meta.get('victim') or {}).get('model')})",
                standard=combined, display=verdict["display"])
    return meta


def rescore_suite(path: Path) -> list[str]:
    """The framework's own `live-report` of each lane's run (its reports and replay rebuilt), then the lane's
    verdict again from the record."""
    lines = []
    for lane_dir in sorted((path / "lanes").glob("*")):
        if not (lane_dir / "meta.json").exists():
            continue
        events = Events(lane_dir / "events.jsonl")
        for run_dir in finished_runs(lane_dir)[-1:]:
            subprocess.run(command("live-report", str(run_dir)), cwd=framework_root(), env=lane_env(lane_dir),
                           capture_output=True, check=False, timeout=600)
            events.emit("attack", "rescore", "the framework rebuilt its live reports; verdict read again")
        meta = analyse_lane(lane_dir, events)
        verdict = meta.get("verdict") or {}
        lines.append(f"{lane_dir.name:<24} {meta.get('standard'):<16} {verdict.get('headline', meta.get('error', ''))}")
    return lines
