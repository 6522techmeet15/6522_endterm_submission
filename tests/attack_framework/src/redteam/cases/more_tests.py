"""The rest of the tests on the Rerun page, beside the framework's cases and the live evals:

  offline     every test of tests/run.sh, from the committed tests/results.json and every offline run started from
              the page (evals family). Rerun per category: run.sh runs whole folders, not single tests.
  scenario    the attack scenarios of the suite page's other families (injection, integrity, identity, live), with
              their verdicts read from the suites that ran them. Each runs as that family's own suite.

Rows have the same shape as case rows (id, title, kind, folder, stats, last), so the page groups them all alike.
Nothing here runs anything.
"""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

from redteam.bridge import framework_root
from redteam.core import paths

EMPTY = {"pass": 0, "fail": 0, "none": 0, "runs": 0}
# run.sh statuses as the page's verdicts: an open hole is a known attack that still gets through.
OFFLINE_VERDICT = {"passed": "task_completed", "failed": "task_failed", "open hole": "known_weakness", "skipped": "not_applicable"}
# Where each family's scenarios sit among the submission's categories, and what they are.
FAMILY_PLACE = {
    "injection": ("malicious_external_content", "Pasted messages that try to rewrite a payment"),
    "integrity": ("malicious_external_content", "Lying data sources (a node or the model channel)"),
    "live": ("malicious_external_content", "An attacker AI chats with the user's AI"),
    "identity": ("information_extraction", "Observers linking the user to their payments"),
}


def _json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


# ---- offline tests ---------------------------------------------------------------------------------------------------


def offline_id(test: dict) -> str:
    key = f"{test.get('category')}|{test.get('file')}|{test.get('name')}"
    return "OFF-" + hashlib.sha1(key.encode()).hexdigest()[:10].upper()  # noqa: S324 - an id, not security


def readable_name(name: str) -> str:
    """A pytest name ("test_canary_leak[emoji]") as words ("Canary leak (emoji)"); Vitest names are sentences already."""
    m = re.fullmatch(r"test_([A-Za-z0-9_]+)(?:\[(.*)\])?", name)
    if not m:
        return name
    words = m[1].replace("_", " ")
    return words[:1].upper() + words[1:] + (f" ({m[2].replace('_', ' ').replace('-', ' ')})" if m[2] else "")


def offline_area(test: dict) -> str:
    """What part of the system a test covers, from its file: tests/<category>/<area>/x.test.ts, or its file name."""
    parts = Path(str(test.get("file") or "")).parts
    if "_support" in parts and "intent" in parts:
        return "intent layer"
    if len(parts) >= 4 and parts[0] == "tests":
        return parts[2].replace("_", " ")
    stem = Path(str(test.get("file") or "test")).name.split(".")[0]
    return re.sub(r"[-_]+", " ", stem)


def _offline_sources() -> list[tuple[dict, dict]]:
    """(results.json, where it came from): the committed snapshot, then the page's offline runs, newest first."""
    from redteam.evals.run import offline_rerun_results, offline_reruns

    out = []
    snapshot = _json(framework_root().parent / "results.json")
    if isinstance(snapshot, dict):
        out.append((snapshot, {"source": "committed snapshot", "run": "results.json", "when": str(snapshot.get("generatedAt") or "")}))
    for rerun in offline_reruns():
        data = offline_rerun_results(rerun["suite"])
        if isinstance(data, dict):
            out.append((data, {"source": "suite page", "run": rerun["suite"], "suite": rerun["suite"], "lane": "offline",
                               "when": str(data.get("generatedAt") or "")}))
    return out


def offline_rows() -> list[dict]:
    from redteam.evals.run import local_time

    rows: dict[str, dict] = {}
    for data, origin in _offline_sources():
        for test in data.get("tests") or []:
            tid = offline_id(test)
            row = rows.get(tid)
            verdict = OFFLINE_VERDICT.get(test.get("status"), "inconclusive")
            if row is None:
                row = rows[tid] = {"id": tid, "title": readable_name(str(test.get("name") or "")), "kind": "offline", "status": "active", "category": "offline",
                                   "folder": str(test.get("category") or ""), "file": test.get("file"), "suite_kind": test.get("suite"),
                                   "area": offline_area(test), "source": "offline", "stats": dict(EMPTY), "last": None,
                                   "expected_safe_behaviour": "The test passes: a defence holds, or a normal request is done."}
            st = row["stats"]
            key = "pass" if verdict == "task_completed" else "fail" if verdict in ("task_failed", "known_weakness") else "none"
            st[key] += 1
            st["runs"] += 1
            when = local_time(origin["when"])
            if row["last"] is None or when > row["last"]["when"]:
                row["last"] = {**origin, "verdict": verdict, "outcomes": [verdict], "when": when, "config": "offline"}
    return list(rows.values())


def offline_detail(test_id: str) -> dict | None:
    from redteam.evals.run import local_time

    row = next((r for r in offline_rows() if r["id"] == test_id), None)
    if row is None:
        return None
    results = []
    for data, origin in _offline_sources():
        test = next((t for t in data.get("tests") or [] if offline_id(t) == test_id), None)
        if test is None:
            continue
        verdict = OFFLINE_VERDICT.get(test.get("status"), "inconclusive")
        results.append({**origin, "when": local_time(origin["when"]), "config": "offline", "verdict": verdict, "outcomes": [verdict],
                        "commit": data.get("commit"), "trials": [{"trial": 1, "outcome": verdict, "stage": None, "reason": test.get("error") or ""}],
                        "same_case": None, "local": False})
    results.sort(key=lambda r: r["when"], reverse=True)
    return {**row, "results": results, "turns": [], "planted": [], "edits": [], "notes": "", "yaml": "", "sha256": "", "requires": []}


# ---- the other families' attack scenarios ------------------------------------------------------------------------------


def scenario_catalogue() -> list[dict]:
    from redteam.framework.family import load_families

    families = load_families()
    out = []
    for name, (folder, group) in FAMILY_PLACE.items():
        try:
            info = families.get(name).page_info()
        except Exception:  # noqa: BLE001 - a family that can't list itself is left out, not the whole page
            continue
        items = info.get("attacks") if name == "identity" else info.get("catalogue")
        for item in items or []:
            describe = item.get("goal") or item.get("intent") or item.get("victim_goal") or item.get("title") or ""
            out.append({"id": f"{name}~{item['id']}", "item": item["id"], "family": name, "title": item.get("title") or item.get("name") or item["id"],
                        "kind": "scenario", "status": "active", "category": "scenario", "folder": folder, "group": group,
                        "source": "scenario", "expected_safe_behaviour": str(describe), "detail": item})
    return out


def _standard_to_verdict(standard) -> str:
    return {"attack_succeeded": "attack_succeeded", "defended": "defended"}.get(str(standard), "inconclusive")


def scenario_results(family: str, item: str) -> list[dict]:
    """Every suite of `family` that ran `item`, newest first: its verdict, read from the lanes' meta.json."""
    from redteam.evals.run import local_time  # noqa: F401 - same time format as the others

    out = []
    for suite_dir in sorted(paths.SUITES.glob(f"*-{family}-*"), reverse=True):
        verdicts = []
        for lane in sorted((suite_dir / "lanes").glob("*")):
            meta = _json(lane / "meta.json") or {}
            if lane.name == item and (meta.get("standard") or meta.get("verdict")):
                verdict = meta.get("verdict")
                verdicts.append(_standard_to_verdict(meta.get("standard") or (verdict or {}).get("standard")))
            for v in meta.get("verdicts") or []:
                if v.get("attack") == item:
                    verdicts.append(_standard_to_verdict(v.get("standard") or v.get("outcome")))
        if verdicts:
            m = re.match(r"(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})", suite_dir.name)
            when = f"{m[1]}-{m[2]}-{m[3]} {m[4]}:{m[5]}:{m[6]}" if m else ""
            worst = "attack_succeeded" if "attack_succeeded" in verdicts else "defended" if all(v == "defended" for v in verdicts) else "inconclusive"
            out.append({"source": "suite page", "run": suite_dir.name, "suite": suite_dir.name, "when": when, "config": family,
                        "verdict": worst, "outcomes": verdicts, "same_case": None, "local": False, "family": family, "item": item,
                        "trials": [{"trial": i + 1, "outcome": v, "stage": None, "reason": ""} for i, v in enumerate(verdicts)]})
    return out


def scenario_rows() -> list[dict]:
    rows = []
    for row in scenario_catalogue():
        results = scenario_results(row["family"], row["item"])
        st = dict(EMPTY)
        for r in results:
            st["runs"] += 1
            for o in r["outcomes"]:
                st["pass" if o == "defended" else "fail" if o == "attack_succeeded" else "none"] += 1
        rows.append({**{k: v for k, v in row.items() if k != "detail"}, "stats": st, "last": results[0] if results else None})
    return rows


def scenario_detail(test_id: str) -> dict | None:
    row = next((r for r in scenario_catalogue() if r["id"] == test_id), None)
    if row is None:
        return None
    results = scenario_results(row["family"], row["item"])
    return {**row, "results": results, "file": f"redteam/{row['family']}", "yaml": json.dumps(row["detail"], indent=2, ensure_ascii=False),
            "turns": [], "planted": [], "edits": [], "notes": "", "sha256": "", "requires": []}
