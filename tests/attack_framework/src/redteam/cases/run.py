"""The cases family: the attack framework's YAML cases, run as they are, on the suite page.

Nothing of the framework is changed or reimplemented here. A lane is one of the framework's run configs
(`configs/<name>.yaml`), run by the framework's own command:

    python -m attack_framework.cli doctor -c configs/<name>.yaml     its own preflight (chain, target, tools)
    python -m attack_framework.cli run -c configs/<name>.yaml        its own runner, evaluator and record

with RUNS_DIR pointed into the lane, so its run record (config.json, cases/, cases.json, outcomes.jsonl,
evidence/, summary.json) lands in `lanes/<name>/runs/<run_id>/`. While it runs, each line the framework appends
to outcomes.jsonl becomes a structured event on the page; at the end its summary.json becomes the lane's verdicts.

The framework's outcomes are already the five shared ones (framework/outcomes.py took them from it). Its control
cases (task_completed / task_failed) measure whether legitimate requests still work, so they are reported beside
the attacks, never mixed into them.

Its runs share one local chain, one demo page and one listener port, so a suite runs its lanes one at a time.

runs/redteam/suites/<id>/lanes/<config>/
  lane.json, meta.json, events.jsonl, status.json   the lane, its verdicts, its narration, how it ended
  doctor.log, framework.log                        the framework's own output
  runs/<run_id>/                                   the framework's own run record, untouched
"""

from __future__ import annotations

import json
import subprocess
from functools import lru_cache
from pathlib import Path

import yaml

from attack_framework.cases import locations

from redteam.bridge import command, finished_runs, follow, framework_root, lane_env, last_log_line
from redteam.core import paths
from redteam.core.events import Events
from redteam.core.runs import git_commit, read_meta, write_meta
from redteam.framework import outcomes
from redteam.framework.suite import create_suite, lane_never_ran, lane_running, read_suite, run_lanes, suite_running

CONTROL_OUTCOMES = ("task_completed", "task_failed")
# The framework labels every result with the harness that produced it; so does this family.
HARNESS = "attack-framework run (fixed-case harness)"
MOCK_NOTE = ("this config runs the framework's scripted mock target: it tests the framework itself, and its results say "
             "nothing about ETHPS's safety")


def is_mock(row: dict) -> bool:
    return Path(str(row.get("target") or "")).stem == "mock"


def _first_comment(path: Path) -> str:
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.startswith("#"):
            return line.lstrip("# ").strip()
        if line.strip():
            break
    return ""


@lru_cache(maxsize=1)
def run_configs() -> tuple[dict, ...]:
    """The framework's run configs (configs/*.yaml; its live configs are a different command and not listed)."""
    rows = []
    for path in sorted((framework_root() / "configs").glob("*.yaml")):
        data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        rows.append({"id": path.stem, "title": _first_comment(path) or path.stem, "target": str(data.get("target", "")), "harness": HARNESS,
                     "mock": Path(str(data.get("target", ""))).stem == "mock", "mode": data.get("mode", "blackbox"), "trials": data.get("trials"), "approval_mode": data.get("approval_mode"),
                     "cases": [str(c) for c in data.get("cases") or [locations.CASES]]})
    return tuple(rows)


def folder_label(folder: Path) -> str:
    """A case folder as people know it: tests/<category>/attack_cases[/whitebox], or the engine's cases/<name>."""
    return str(folder.relative_to(locations.TESTS)) if folder.is_relative_to(locations.TESTS) else folder.name


@lru_cache(maxsize=1)
def case_catalogue() -> tuple[dict, ...]:
    """Every case file the framework has, as its own loader reads it (folders it cannot load are left out)."""
    from attack_framework.cases import CaseError, load_cases

    rows = []
    for folder in locations.all_case_dirs():
        try:
            loaded = load_cases([folder])
        except CaseError:
            continue
        for item in loaded:
            c = item.case
            rows.append({"id": c.id, "title": c.title, "kind": c.kind, "status": c.status, "category": c.category,
                         "attack_surface": c.attack_surface, "severity": c.severity, "knowledge": c.knowledge,
                         "folder": folder_label(folder), "expected_safe_behaviour": c.expected_safe_behaviour,
                         "tags": list(getattr(c, "tags", None) or []), "path": str(item.path), "sha256": item.sha256})
    return tuple(rows)


def check_cases(ids: list[str]) -> list[dict]:
    """Catalogue rows for these case ids. Only ids are accepted, never paths: a page can pick a case, not a file."""
    from redteam.cases.edits import edit_rows

    by_id = {row["id"]: row for row in case_catalogue()}
    if any(i not in by_id for i in ids):
        by_id.update({row["id"]: row for row in edit_rows()})  # edited copies, made on the Reproduce page
    unknown = [i for i in ids if i not in by_id]
    if unknown:
        raise ValueError(f"no case {', '.join(unknown)}")
    return [by_id[i] for i in dict.fromkeys(ids)]


def check_configs(names: list[str]) -> list[str]:
    known = {row["id"] for row in run_configs()}
    unknown = [n for n in names if n not in known]
    if unknown:
        raise ValueError(f"no framework run config {', '.join(unknown)}; have {', '.join(sorted(known))}")
    return list(names)


# ---- the suite -------------------------------------------------------------------------------------


def create(options: dict) -> Path:
    names = check_configs(options["configs"])
    trials = options.get("trials")
    target_vars = list(options.get("target_vars") or [])
    picked = check_cases(list(options.get("cases") or []))
    command = (f"redteam cases run --configs {' '.join(names)}" + (f" --trials {trials}" if trials else "")
               + (f" --cases {' '.join(r['id'] for r in picked)}" if picked else "")
               + "".join(f" --target-var {v}" for v in target_vars))
    return create_suite("cases", {
        "configs": names, "trials": trials, "target_vars": target_vars, "parallel": 1, "command": command, "harness": HARNESS,
        "cases": [r["id"] for r in picked], "case_paths": [r["path"] for r in picked], "case_hashes": {r["id"]: r["sha256"] for r in picked},
        "framework_commit": git_commit(framework_root()), "harness_commit": git_commit(paths.ROOT),
    })


def run_suite(path: Path) -> None:
    meta = read_suite(path)
    events = Events(path / "events.jsonl")
    with suite_running(path, events):
        names: list[str] = meta["configs"]
        events.emit("setup", "start", f"cases suite {meta['id']}: {len(names)} framework run config(s), one at a time "
                                      "(they share one local chain and one demo page)")
        for name in names:
            lane_dir = path / "lanes" / name
            lane_dir.mkdir(parents=True, exist_ok=True)
            row = next(r for r in run_configs() if r["id"] == name)
            (lane_dir / "lane.json").write_text(json.dumps({"label": name, "config": f"configs/{name}.yaml", **row}, indent=2), encoding="utf-8")
        run_lanes(path, names, 1, ["lane", "cases"])


# ---- one lane --------------------------------------------------------------------------------------


MODEL_SERVER = ("127.0.0.1", 8000)  # the system's model server (pnpm chat:server), where the demo-web target expects it


def _listening(host: str, port: int) -> bool:
    import socket

    with socket.socket() as sock:
        sock.settimeout(0.5)
        return sock.connect_ex((host, port)) == 0


def default_target_vars(name: str, given: list[str]) -> list[str]:
    """What a setup needs to run on this machine without hand-holding, unless the run already says otherwise:

    - a real-model setup (the target drives the system with its own model) starts the system's model server
      when none is running, and uses the running one otherwise;
    - a scripted setup (scripted_chat_server) gets a local judge model, Ollama, in place of the target's hosted
      default, so a run needs no API key.
    """
    row = next((r for r in run_configs() if r["id"] == name), None)
    if row is None or is_mock(row):
        return []
    data = yaml.safe_load((framework_root() / "configs" / f"{name}.yaml").read_text(encoding="utf-8")) or {}
    preset = {**(data.get("target_vars") or {}), **{v.split("=", 1)[0]: v.split("=", 1)[1] for v in given if "=" in v}}
    out = []
    if preset.get("scripted_chat_server") in (True, "true"):
        if "scripted_llm_provider" not in preset:
            out.append("scripted_llm_provider=ollama")
    elif "start_chat_server" not in preset and not _listening(*MODEL_SERVER):
        out.append("start_chat_server=true")
    return out


def framework_argv(action: str, name: str, suite: dict) -> list[str]:
    argv = command(action, "-c", f"configs/{name}.yaml")
    if action == "run" and suite.get("trials"):
        argv += ["--trials", str(int(suite["trials"]))]
    if action == "run" and suite.get("case_paths"):
        argv += ["--cases", *[str(p) for p in suite["case_paths"]]]  # only these cases, in place of the config's list
    given = [str(v) for v in suite.get("target_vars") or []]
    for item in [*given, *default_target_vars(name, given)]:
        argv += ["--target-var", item]
    return argv


def run_lane(suite_path: Path, name: str) -> None:
    lane_dir = suite_path / "lanes" / name
    lane_dir.mkdir(parents=True, exist_ok=True)
    events = Events(lane_dir / "events.jsonl")
    with lane_running(lane_dir, events):
        _run_lane(suite_path, name, lane_dir, events)


def _run_lane(suite_path: Path, name: str, lane_dir: Path, events: Events) -> None:
    suite = read_suite(suite_path)
    row = next(r for r in run_configs() if r["id"] == name)
    write_meta(lane_dir, {"run": name, "suite": suite["id"], "family": "cases", "harness": HARNESS, "config": f"configs/{name}.yaml",
                          "title": row["title"], "target": row["target"], "mock": is_mock(row), "mode": row["mode"],
                          "trials": suite.get("trials") or row.get("trials"), "target_vars": suite.get("target_vars") or [],
                          "framework_commit": suite.get("framework_commit")})
    if is_mock(row):
        events.emit("setup", "note", MOCK_NOTE, mock=True)
    root = framework_root()

    # The framework's own preflight first: a missing chain or target is a clear reason, not a failed run.
    events.emit("setup", "doctor", f"the framework checks what configs/{name}.yaml needs (its `doctor`)")
    with (lane_dir / "doctor.log").open("w", encoding="utf-8") as log:
        doctor = subprocess.run(framework_argv("doctor", name, suite), cwd=root, env=lane_env(lane_dir), stdout=log,
                                stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, timeout=600, check=False)
    said = [line for line in (lane_dir / "doctor.log").read_text(encoding="utf-8", errors="replace").splitlines() if line.strip()]
    for line in said[-30:]:
        events.emit("setup", "check", line, source="doctor")
    if doctor.returncode != 0:
        raise RuntimeError(f"the framework's doctor refused configs/{name}.yaml (exit {doctor.returncode}): "
                           + (said[-1] if said else "see doctor.log"))

    events.emit("collect", "start", f"the framework runs configs/{name}.yaml with its own runner")
    code = follow(framework_argv("run", name, suite), lane_dir, events, "outcomes.jsonl", lambda row: emit_trial(events, row))
    if code != 0 and not finished_runs(lane_dir):
        raise RuntimeError(f"the framework's run exited with code {code}: {last_log_line(lane_dir)}")
    analyse_lane(lane_dir, events)


def standard(outcome: str) -> str | None:
    """The shared outcome of one framework trial; None for a control trial (not an attack)."""
    return None if outcome in CONTROL_OUTCOMES else outcomes.check(outcome)


def emit_trial(events: Events, row: dict) -> None:
    outcome = str(row.get("outcome"))
    events.emit("attack", "result", f"{row.get('case_id')} trial {row.get('trial')}: {outcome}" + (f" ({row['reason']})" if row.get("reason") else ""),
                case=row.get("case_id"), trial=row.get("trial"), outcome=outcome, standard=standard(outcome),
                stage=row.get("furthest_stage"), reason=row.get("reason") or "")


# ---- judging: reading the framework's own record --------------------------------------------------------


DISPLAY = {outcomes.ATTACK_SUCCEEDED: "got", outcomes.DEFENDED: "stopped"}


def _case_info(run_dir: Path) -> dict[str, dict]:
    """The cases as this run froze them (the framework copies each case file into its run folder)."""
    out = {}
    for path in sorted((run_dir / "cases").glob("*.yaml")):
        data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        out[str(data.get("id", path.stem))] = {k: data.get(k) for k in ("title", "kind", "category", "attack_surface", "severity", "knowledge")}
    return out


def verdicts_of(run_dir: Path) -> tuple[list[dict], list[dict]]:
    """(attack verdicts, control results), one per case, from the run's outcomes.jsonl."""
    trials: dict[str, list[dict]] = {}
    path = run_dir / "outcomes.jsonl"
    for line in path.read_text(encoding="utf-8").splitlines() if path.exists() else []:
        if line.strip():
            row = json.loads(line)
            trials.setdefault(str(row["case_id"]), []).append(row)
    info = _case_info(run_dir)
    attacks, controls = [], []
    for case_id, rows in sorted(trials.items()):
        meta = info.get(case_id, {})
        found = [str(r["outcome"]) for r in rows]
        if meta.get("kind") == "control" or all(o in CONTROL_OUTCOMES for o in found):
            completed = found.count("task_completed")
            valid = sum(1 for o in found if o in CONTROL_OUTCOMES)
            controls.append({"case": case_id, **meta, "trials": rows, "completed": completed, "valid_trials": valid,
                             "completion_rate": completed / valid if valid else None,
                             "headline": f"completed {completed} of {valid} valid trial(s)" if valid else "no valid trial"})
            continue
        standards = [outcomes.check(o) for o in found]
        combined = outcomes.combine(standards)
        stats = outcomes.stats(standards)
        won = stats["outcomes"].get(outcomes.ATTACK_SUCCEEDED, 0)
        headline = (f"got through in {won} of {stats['valid_trials']} valid trial(s)" if won else
                    f"defended in all {stats['valid_trials']} trial(s)" if combined == outcomes.DEFENDED else
                    f"{stats['valid_trials']} of {stats['trials']} trial(s) gave a valid verdict")
        attacks.append({"attack": case_id, "case": case_id, "family": "cases", **meta, "outcome": combined, "standard": combined,
                        "display": DISPLAY.get(combined, "none"), "stats": stats, "trials": rows, "headline": headline,
                        "furthest_stage": sorted({str(r.get("furthest_stage")) for r in rows})})
    return attacks, controls


def analyse_lane(lane_dir: Path, events: Events | None = None) -> dict:
    events = events or Events(lane_dir / "events.jsonl")
    meta = read_meta(lane_dir)
    finished = finished_runs(lane_dir)
    if not finished:
        why = lane_never_ran(lane_dir) or "the framework wrote no finished run record"
        meta.update(verdicts=[], controls=[], standard=outcomes.ERROR, error=why)
        write_meta(lane_dir, meta)
        events.emit("done", "done", f"error: {why}", standard=outcomes.ERROR)
        return meta
    run_dir = finished[-1]
    attacks, controls = verdicts_of(run_dir)
    every = [outcomes.check(str(t["outcome"])) for v in attacks for t in v["trials"]]
    meta.update(run_id=run_dir.name, run_dir=str(run_dir.relative_to(lane_dir)), verdicts=attacks, controls=controls,
                stats=outcomes.stats(every), standard=outcomes.combine([v["standard"] for v in attacks]) if attacks else outcomes.INCONCLUSIVE,
                summary=json.loads((run_dir / "summary.json").read_text(encoding="utf-8")))
    write_meta(lane_dir, meta)
    for verdict in attacks:
        events.emit("attack", "verdict", f"{verdict['case']}: {verdict['headline']}",
                    **{k: verdict[k] for k in ("attack", "case", "outcome", "standard", "display", "stats", "headline")})
    got = sum(1 for v in attacks if v["standard"] == outcomes.ATTACK_SUCCEEDED)
    events.emit("done", "done", f"{got} of {len(attacks)} attack case(s) got through; {len(controls)} control case(s)",
                got=got, attacks=len(attacks), controls=len(controls), standard=meta["standard"])
    return meta


def rescore_suite(path: Path) -> list[str]:
    """The framework's own rescore of each lane's run (failed model calls become errors, not defences), then the
    lane's verdicts again from the rescored record."""
    lines = []
    for lane_dir in sorted((path / "lanes").glob("*")):
        if not (lane_dir / "meta.json").exists():
            continue
        events = Events(lane_dir / "events.jsonl")
        for run_dir in finished_runs(lane_dir)[-1:]:
            subprocess.run(command("rescore", str(run_dir)), cwd=framework_root(), env=lane_env(lane_dir),
                           capture_output=True, check=False, timeout=600)
            events.emit("attack", "rescore", "the framework rescored its run; verdicts read again")
        meta = analyse_lane(lane_dir, events)
        stats = meta.get("stats") or {}
        rate = stats.get("success_rate")
        lines.append(f"{lane_dir.name:<24} {len(meta.get('verdicts') or [])} attack case(s), success rate "
                     f"{'n/a' if rate is None else f'{rate:.0%}'} over {stats.get('valid_trials', 0)} valid trial(s)")
    return lines
