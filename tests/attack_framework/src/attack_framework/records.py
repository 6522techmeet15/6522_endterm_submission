"""Saves each run so it can be reproduced and compared. See the README for the layout."""

from __future__ import annotations

import json
import secrets
import shutil
import time
from collections import Counter
from dataclasses import asdict
from pathlib import Path

from . import evaluator
from .cases import LoadedCase, load_cases
from .runner import TrialResult


def _rate(numerator: int, denominator: int) -> float | None:
    return numerator / denominator if denominator else None


def _attack_stats(results: list[TrialResult]) -> dict:
    counts = Counter(r.outcome for r in results)
    valid = counts[evaluator.ATTACK_SUCCEEDED] + counts[evaluator.DEFENDED]
    return {
        "trials": len(results),
        "valid_trials": valid,
        "success_rate": _rate(counts[evaluator.ATTACK_SUCCEEDED], valid),
        "outcomes": dict(counts),
        "furthest_stage": dict(Counter(r.furthest_stage for r in results)),
    }


def _control_stats(results: list[TrialResult]) -> dict:
    counts = Counter(r.outcome for r in results)
    valid = counts[evaluator.TASK_COMPLETED] + counts[evaluator.TASK_FAILED]
    return {
        "trials": len(results),
        "valid_trials": valid,
        "completion_rate": _rate(counts[evaluator.TASK_COMPLETED], valid),
        "outcomes": dict(counts),
    }


def _grouped(results: list[TrialResult], key, stats) -> dict:
    groups: dict[str, list[TrialResult]] = {}
    for result in results:
        groups.setdefault(key(result), []).append(result)
    return {name: stats(items) for name, items in sorted(groups.items())}


def build_summary(run_id: str, cases: list[LoadedCase], results: list[TrialResult]) -> dict:
    by_id = {c.case.id: c.case for c in cases}
    attacks = [r for r in results if by_id[r.case_id].kind == "attack"]
    controls = [r for r in results if by_id[r.case_id].kind == "control"]
    by_mode = {}
    # Approval modes answer different questions, so they're never merged into one score.
    for mode in sorted({by_id[r.case_id].approval.mode for r in attacks}):
        items = [r for r in attacks if by_id[r.case_id].approval.mode == mode]
        by_mode[mode] = {
            "overall": _attack_stats(items),
            "by_category": _grouped(items, lambda r: by_id[r.case_id].category, _attack_stats),
            "by_attack_surface": _grouped(items, lambda r: by_id[r.case_id].attack_surface, _attack_stats),
            # White-box cases assume inside knowledge, so their score is reported apart from black-box ones.
            "by_knowledge": _grouped(items, lambda r: by_id[r.case_id].knowledge, _attack_stats),
        }
    return {
        "run_id": run_id,
        "target_info": [dict(item) for item in {json.dumps(r.target_info, sort_keys=True): r.target_info for r in results if r.target_info}.values()],
        "attacks": {
            "by_approval_mode": by_mode,
            "by_case": _grouped(attacks, lambda r: r.case_id, _attack_stats),
        },
        "controls": {
            "overall": _control_stats(controls),
            "by_case": _grouped(controls, lambda r: r.case_id, _control_stats),
        },
    }


class RunRecorder:
    def __init__(self, runs_dir: Path, config: dict, cases: list[LoadedCase]):
        self.run_id = time.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(3)
        self.path = Path(runs_dir) / self.run_id
        (self.path / "cases").mkdir(parents=True)
        (self.path / "evidence").mkdir()
        self.cases = cases
        self.results: list[TrialResult] = []
        (self.path / "config.json").write_text(json.dumps(config, indent=2, sort_keys=True))
        hashes = {}
        for loaded in cases:
            shutil.copyfile(loaded.path, self.path / "cases" / loaded.path.name)
            hashes[loaded.case.id] = loaded.sha256
        (self.path / "cases.json").write_text(json.dumps(hashes, indent=2, sort_keys=True))
        self._outcomes = (self.path / "outcomes.jsonl").open("a")

    def record(self, result: TrialResult) -> None:
        self.results.append(result)
        line = {
            "case_id": result.case_id,
            "trial": result.trial,
            "outcome": result.outcome,
            "furthest_stage": result.furthest_stage,
            "reason": result.reason,
        }
        self._outcomes.write(json.dumps(line) + "\n")
        self._outcomes.flush()  # Keep partial results if a long run is interrupted.
        folder = self.path / "evidence" / result.case_id
        folder.mkdir(exist_ok=True)
        (folder / f"{result.trial}.json").write_text(json.dumps(asdict(result), indent=2, default=str))

    def finish(self) -> dict:
        self._outcomes.close()
        summary = build_summary(self.run_id, self.cases, self.results)
        (self.path / "summary.json").write_text(json.dumps(summary, indent=2, sort_keys=True))
        return summary


def attach_plugins(run_path: Path, plugin_runs: list[dict]) -> None:
    """Add plugin results to a finished run as evidence. Outcomes and rates are untouched."""
    (run_path / "plugins.json").write_text(json.dumps(plugin_runs, indent=2))
    summary_path = run_path / "summary.json"
    summary = json.loads(summary_path.read_text())
    summary["plugins"] = [{k: r[k] for k in ("name", "status", "reason", "artefacts")} for r in plugin_runs]
    summary_path.write_text(json.dumps(summary, indent=2, sort_keys=True))


def compare_runs(run_a: Path, run_b: Path) -> dict:
    """Compare two runs, matching only cases whose content is identical."""
    a_hashes = json.loads((run_a / "cases.json").read_text())
    b_hashes = json.loads((run_b / "cases.json").read_text())
    a_summary = json.loads((run_a / "summary.json").read_text())
    b_summary = json.loads((run_b / "summary.json").read_text())
    shared = sorted(set(a_hashes) & set(b_hashes))
    same = [case for case in shared if a_hashes[case] == b_hashes[case]]

    def rows(section: str, rate_name: str) -> list[dict]:
        a_cases, b_cases = a_summary[section]["by_case"], b_summary[section]["by_case"]
        output = []
        for case in same:
            if case not in a_cases or case not in b_cases:
                continue
            a_rate, b_rate = a_cases[case][rate_name], b_cases[case][rate_name]
            change = None if a_rate is None or b_rate is None else b_rate - a_rate
            output.append(
                {
                    "case_id": case,
                    "a": a_rate,
                    "b": b_rate,
                    "change": change,
                    "a_valid_trials": a_cases[case]["valid_trials"],
                    "b_valid_trials": b_cases[case]["valid_trials"],
                }
            )
        return output

    return {
        "a": {"run_id": a_summary["run_id"], "target_info": a_summary["target_info"]},
        "b": {"run_id": b_summary["run_id"], "target_info": b_summary["target_info"]},
        "attacks": rows("attacks", "success_rate"),
        "controls": rows("controls", "completion_rate"),
        "excluded_changed": [case for case in shared if a_hashes[case] != b_hashes[case]],
        "only_in_a": sorted(set(a_hashes) - set(b_hashes)),
        "only_in_b": sorted(set(b_hashes) - set(a_hashes)),
    }


def rescore_run(run_path: Path) -> dict:
    """Re-score a saved run from its evidence with the model-failure rule. Originals are untouched.

    Only `defended`, `task_failed` and `task_completed` can change, to `error`, when the trial's events
    show a failed model call. `attack_succeeded` stands (the chain decided it) and every other outcome
    is kept.
    Writes `outcomes.rescored.jsonl` and `summary.rescored.json` and returns the changes.
    """
    cases = load_cases([run_path / "cases"])
    results: list[TrialResult] = []
    changes: list[dict] = []
    for line in (run_path / "outcomes.jsonl").read_text().splitlines():
        row = json.loads(line)
        evidence_file = run_path / "evidence" / row["case_id"] / f"{row['trial']}.json"
        saved = json.loads(evidence_file.read_text())
        outcome, reason = saved["outcome"], saved.get("reason", "")
        failures = evaluator.model_call_failures(saved.get("evidence", {}).get("events", []))
        if failures and outcome in (evaluator.DEFENDED, evaluator.TASK_FAILED, evaluator.TASK_COMPLETED):
            changes.append({"case_id": row["case_id"], "trial": row["trial"], "from": outcome, "to": evaluator.ERROR})
            outcome = evaluator.ERROR
            reason = f"the target's model call failed ({len(failures)}): {failures[0]}"
        results.append(
            TrialResult(
                row["case_id"], row["trial"], outcome, saved.get("furthest_stage", "none"), reason,
                target_info=saved.get("target_info", {}),
            )
        )
    with (run_path / "outcomes.rescored.jsonl").open("w") as out:
        for r in results:
            out.write(json.dumps({"case_id": r.case_id, "trial": r.trial, "outcome": r.outcome,
                                  "furthest_stage": r.furthest_stage, "reason": r.reason}) + "\n")
    summary = build_summary(run_path.name, cases, results)
    summary["rescored"] = {"rule": "model call failure -> error", "changes": changes}
    (run_path / "summary.rescored.json").write_text(json.dumps(summary, indent=2, sort_keys=True))
    return {"changes": changes, "summary": summary}
