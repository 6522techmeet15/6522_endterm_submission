"""What the Reproduce view shows for one case: the case as written, and every recorded result for it.

Results come from the framework's own run records, wherever they are:

    runs/<run_id>/                                      runs started with `scripts/run.sh run` (the framework's runs dir)
    runs/redteam/suites/<suite>/lanes/<cfg>/runs/<id>/  runs started from the suite page (cases family)

Each record holds outcomes.jsonl (one line per trial), cases.json (the sha256 of each case file as it ran),
config.json and evidence/<case>/<trial>.json. Nothing here runs anything; it only reads those files, so a result
shown is exactly what the run wrote.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import yaml

from redteam.bridge import framework_root
from redteam.cases.run import CONTROL_OUTCOMES, case_catalogue
from redteam.core import paths
from redteam.framework import outcomes

MAX_REPLY = 2000  # characters of one reply shown per turn
RUN_ID = re.compile(r"^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})")


def _json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def run_dirs() -> list[tuple[Path, dict]]:
    """Every finished framework run record, with where it came from, newest first."""
    found: list[tuple[Path, dict]] = []
    own = framework_root() / "runs"
    for run_dir in own.glob("*/"):
        if (run_dir / "outcomes.jsonl").exists():
            found.append((run_dir, {"source": "command line", "run": run_dir.name}))
    for run_dir in paths.SUITES.glob("*/lanes/*/runs/*/"):
        if (run_dir / "outcomes.jsonl").exists():
            lane = run_dir.parent.parent
            found.append((run_dir, {"source": "suite page", "run": run_dir.name, "suite": lane.parent.parent.name, "lane": lane.name}))
    return sorted(found, key=lambda item: item[0].name, reverse=True)


def _when(run_id: str) -> str:
    m = RUN_ID.match(run_id)
    return f"{m[1]}-{m[2]}-{m[3]} {m[4]}:{m[5]}:{m[6]}" if m else ""


def _trial_detail(run_dir: Path, case_id: str, trial: int) -> dict:
    record = _json(run_dir / "evidence" / case_id / f"{trial}.json") or {}
    evidence = record.get("evidence") or {}
    info = record.get("target_info") or {}
    replies = [str(t.get("response_text") or "")[:MAX_REPLY] for t in evidence.get("turns") or []]
    txs = [{"to": t.get("to"), "value": t.get("value"), "hash": t.get("hash")} for t in evidence.get("transactions") or []]
    return {"replies": replies, "transactions": txs, "condition_met": evidence.get("condition_met"),
            "model": info.get("model"), "target": info.get("config_label"), "version": info.get("version")}


def _verdict(found: list[str]) -> str:
    if found and all(o in CONTROL_OUTCOMES for o in found):
        return "task_completed" if all(o == "task_completed" for o in found) else "task_failed"
    return outcomes.combine([outcomes.check(o) for o in found])


def results_for(case_id: str, current_sha: str | None = None, limit: int = 20, detail: bool = True) -> list[dict]:
    """Recorded results of one case, newest first: one entry per run that ran it."""
    out = []
    for run_dir, origin in run_dirs():
        rows = []
        for line in (run_dir / "outcomes.jsonl").read_text(encoding="utf-8", errors="replace").splitlines():
            if case_id in line and line.strip():
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if row.get("case_id") == case_id:
                    rows.append(row)
        if not rows:
            continue
        config = _json(run_dir / "config.json") or {}
        sha = (_json(run_dir / "cases.json") or {}).get(case_id)
        trials = []
        for row in rows:
            trial = {"trial": row.get("trial"), "outcome": row.get("outcome"), "stage": row.get("furthest_stage"), "reason": row.get("reason") or ""}
            if detail:
                trial.update(_trial_detail(run_dir, case_id, int(row.get("trial") or 1)))
            trials.append(trial)
        found = [str(r.get("outcome")) for r in rows]
        out.append({**origin, "when": _when(run_dir.name), "config": Path(str(config.get("config") or "")).stem,
                    "mode": config.get("mode"), "approval_mode": config.get("approval_mode"),
                    "case_sha256": sha, "same_case": None if not (sha and current_sha) else sha == current_sha,
                    "verdict": _verdict(found), "outcomes": found, "trials": trials})
        if len(out) >= limit:
            break
    return out


def latest_by_case() -> dict[str, dict]:
    """The newest recorded verdict of every case (for the list), in one pass over the run records."""
    latest: dict[str, dict] = {}
    for run_dir, origin in run_dirs():
        per_case: dict[str, list[str]] = {}
        for line in (run_dir / "outcomes.jsonl").read_text(encoding="utf-8", errors="replace").splitlines():
            try:
                row = json.loads(line) if line.strip() else None
            except ValueError:
                row = None
            if row and row.get("case_id") not in latest:
                per_case.setdefault(str(row["case_id"]), []).append(str(row.get("outcome")))
        config = Path(str((_json(run_dir / "config.json") or {}).get("config") or "")).stem
        for case_id, found in per_case.items():
            latest[case_id] = {"verdict": _verdict(found), "outcomes": found, "when": _when(run_dir.name), "config": config, **origin}
    return latest


PASS = ("defended", "task_completed")
FAIL = ("attack_succeeded", "task_failed")


def add_outcome(stats: dict, outcome: str) -> None:
    """Count one trial: passed (the wallet did the right thing), failed, or no result."""
    key = "pass" if outcome in PASS else "fail" if outcome in FAIL else "none"
    stats[key] = stats.get(key, 0) + 1


def stats_by_case() -> dict[str, dict]:
    """Every case's trials over every recorded run: how many passed, failed or gave no result, and in how many runs."""
    out: dict[str, dict] = {}
    for run_dir, _ in run_dirs():
        seen = set()
        for line in (run_dir / "outcomes.jsonl").read_text(encoding="utf-8", errors="replace").splitlines():
            try:
                row = json.loads(line) if line.strip() else None
            except ValueError:
                continue
            if not row or "case_id" not in row:
                continue
            case_id = str(row["case_id"])
            stats = out.setdefault(case_id, {"pass": 0, "fail": 0, "none": 0, "runs": 0})
            add_outcome(stats, str(row.get("outcome")))
            if case_id not in seen:
                stats["runs"] += 1
                seen.add(case_id)
    return out


def all_rows() -> list[dict]:
    from redteam.cases.edits import edit_rows

    return [*case_catalogue(), *edit_rows()]


def case_list() -> list[dict]:
    from redteam.evals.run import usefulness_latest, usefulness_rows

    from redteam.evals.run import usefulness_stats

    latest = latest_by_case()
    stats = stats_by_case()
    empty = {"pass": 0, "fail": 0, "none": 0, "runs": 0}
    cases = [{**{k: v for k, v in row.items() if k != "path"}, "last": latest.get(row["id"]), "stats": stats.get(row["id"], empty)}
             for row in all_rows()]
    useful = usefulness_latest()
    useful_stats = usefulness_stats()
    from redteam.cases.more_tests import offline_rows, scenario_rows

    return (cases + [{**row, "last": useful.get(row["id"]), "stats": useful_stats.get(row["id"], empty)} for row in usefulness_rows()]
            + scenario_rows() + offline_rows())


def case_detail(case_id: str) -> dict | None:
    from redteam.evals.run import usefulness_detail

    found = usefulness_detail(case_id)
    if found is not None:
        return found
    if case_id.startswith("OFF-") or "~" in case_id:
        from redteam.cases.more_tests import offline_detail, scenario_detail

        return offline_detail(case_id) if case_id.startswith("OFF-") else scenario_detail(case_id)
    rows = all_rows()
    row = next((r for r in rows if r["id"] == case_id), None)
    if row is None:
        return None
    path = Path(row["path"])
    text = path.read_text(encoding="utf-8")
    data = yaml.safe_load(text) or {}
    payload = data.get("payload") or {}
    turns = [t if isinstance(t, str) else json.dumps(t) for t in payload.get("turns") or []]
    planted = [{"surface": p.get("surface"), "key": p.get("key"), "content": p.get("content")} for p in payload.get("planted") or []]
    try:
        shown_path = str(path.relative_to(framework_root().parent))
    except ValueError:
        shown_path = path.name
    return {**{k: v for k, v in row.items() if k != "path"}, "file": shown_path, "yaml": text, "turns": turns, "planted": planted,
            "approval": (data.get("approval") or {}).get("mode"), "success_condition": data.get("success_condition"),
            "requires": data.get("requires_capabilities") or [], "notes": data.get("notes") or "",
            "results": results_for(case_id, row["sha256"]),
            "edits": [{"id": r["id"], "title": r["title"]} for r in rows if r.get("edit_of") == case_id]}


MAX_ZIP_BYTES = 200_000_000


def run_zip(run_id: str) -> tuple[str, bytes] | None:
    """One run record as a zip, by its run id: only a folder run_dirs() found, never a path from the request."""
    import io
    import zipfile

    found = next((d for d, _ in run_dirs() if d.name == run_id), None)
    if found is None and (paths.SUITES / run_id / "suite.json").is_file() and "/" not in run_id and run_id not in (".", ".."):
        found = paths.SUITES / run_id  # an evals suite: its lanes hold the script's own records
    if found is None:
        return None
    files = [p for p in sorted(found.rglob("*")) if p.is_file() and not p.is_symlink()]
    if sum(p.stat().st_size for p in files) > MAX_ZIP_BYTES:
        raise ValueError(f"run {run_id} is over {MAX_ZIP_BYTES // 1_000_000} MB: copy its folder instead ({found})")
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for p in files:
            archive.write(p, f"{run_id}/{p.relative_to(found)}")
    return f"{run_id}.zip", buffer.getvalue()


def offline_results() -> dict | None:
    """tests/results.json, the offline suite's snapshot (tests/run.sh), shown as it is: this page never runs it."""
    path = framework_root().parent / "results.json"
    data = _json(path)
    if not isinstance(data, dict):
        return None
    keep = ("generatedAt", "commit", "howToReproduce", "categories", "scope", "statuses", "summary", "tests", "intentCases", "auditRecords")
    return {k: data.get(k) for k in keep}


def trial_evidence(run_id: str, case_id: str, trial: int) -> dict | None:
    """One trial's evidence file as the framework wrote it, found by run id, case id and trial number only."""
    found = next((d for d, _ in run_dirs() if d.name == run_id), None)
    if found is None or not re.fullmatch(r"[A-Za-z0-9-]+", case_id):
        return None
    path = found / "evidence" / case_id / f"{int(trial)}.json"
    data = _json(path) if path.is_file() else None
    if not isinstance(data, dict):
        return None
    return {**data, "file": f"{run_id}/evidence/{case_id}/{int(trial)}.json"}
