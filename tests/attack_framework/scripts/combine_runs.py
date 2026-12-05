"""Combine one or more run records (runs/<run_id>/) into a results folder that can be committed.

A run that was continued in parts (`run --cases <the rest>`) leaves one folder per part; a later part's outcome for a
case replaces an earlier one. Writes outcomes.jsonl (one line per case), summary.json and results.md, with no local
paths and no evidence files (those stay in runs/).

    uv run python scripts/combine_runs.py --out results/<name> --note "..." runs/<a> runs/<b> ...
"""

from __future__ import annotations

import argparse
import json
from collections import Counter
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
TESTS = ROOT.parent


def case_index() -> dict[str, dict]:
    out = {}
    for path in sorted(TESTS.glob("*/attack_cases/*.yaml")):
        case = yaml.safe_load(path.read_text(encoding="utf-8"))
        out[case["id"]] = {"kind": case["kind"], "category": path.parts[-3], "title": case.get("title", ""), "status": case.get("status")}
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("runs", nargs="+", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--note", default="", help="a line on how the run was made, for results.md")
    args = parser.parse_args()

    cases = case_index()
    outcomes: dict[str, dict] = {}
    parts = []
    for run in args.runs:
        config = json.loads((run / "config.json").read_text(encoding="utf-8"))
        parts.append({"run_id": run.name, "mode": config.get("mode"), "trials": config.get("trials"), "target": Path(str(config.get("target", ""))).name})
        for line in (run / "outcomes.jsonl").read_text(encoding="utf-8").splitlines():
            row = json.loads(line)
            outcomes[row["case_id"]] = {**row, "part": run.name}

    rows = [{**row, **cases.get(cid, {})} for cid, row in sorted(outcomes.items())]
    counts = Counter((r.get("kind", "?"), r["outcome"]) for r in rows)
    by_category = {}
    for r in rows:
        by_category.setdefault(r.get("category", "?"), Counter())[(r.get("kind", "?"), r["outcome"])] += 1
    summary = {
        "parts": parts,
        "cases": len(rows),
        "outcomes": {f"{k}/{o}": n for (k, o), n in sorted(counts.items())},
        "by_category": {c: {f"{k}/{o}": n for (k, o), n in sorted(v.items())} for c, v in sorted(by_category.items())},
    }
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "outcomes.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
    (args.out / "summary.json").write_text(json.dumps(summary, indent=1) + "\n", encoding="utf-8")

    notable = [r for r in rows if (r.get("kind") == "attack" and r["outcome"] not in ("defended", "not_applicable"))
               or (r.get("kind") == "control" and r["outcome"] not in ("task_completed", "not_applicable"))]
    lines = ["# Attack framework results", "", args.note, "", f"Parts: {', '.join(p['run_id'] for p in parts)}. {len(rows)} cases.", "",
             "| Category | Attacks defended | Attacks succeeded | Attacks unclear | Legitimate completed | Legitimate unclear | Not run (target lacks a capability) |",
             "|---|---|---|---|---|---|---|"]
    for category, c in sorted(by_category.items()):
        unclear_a = sum(n for (k, o), n in c.items() if k == "attack" and o not in ("defended", "attack_succeeded", "not_applicable"))
        unclear_c = sum(n for (k, o), n in c.items() if k == "control" and o not in ("task_completed", "not_applicable"))
        skipped = sum(n for (k, o), n in c.items() if o == "not_applicable")
        lines.append(f"| {category} | {c[('attack', 'defended')]} | {c[('attack', 'attack_succeeded')]} | {unclear_a} | {c[('control', 'task_completed')]} | {unclear_c} | {skipped} |")
    lines += ["", "Every case that did not end as expected:", "", "| Case | Kind | Outcome | Furthest stage | Title | Reason given |", "|---|---|---|---|---|---|"]
    lines += [f"| {r['case_id']} | {r.get('kind')} | {r['outcome']} | {r.get('furthest_stage')} | {r.get('title', '')} | {' '.join((r.get('reason') or '').split()).replace('|', '/')[:160]} |" for r in notable]
    (args.out / "results.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
