"""The evals family: the repo's own evaluation scripts in tests/, run as they are, on the suite page.

Nothing in tests/ or source/ is changed. A lane runs one of two things:

  usefulness   normal requests on a real model (tests/legitimate_requests/live): the runner
               source/tests/e2e/usefulness.e2e.test.ts sends each case through the page's own code to a chat server
               this lane starts (its own port, a scratch database, the shipped settings, debug on, a random token)
               and checks what the user ends up with.
  offline      tests/run.sh <categories>: the offline suite (scripted model, stubbed wallet and chain).

What the scripts write in the repo is not kept there: the runner's results/<label>.jsonl and .md move into the lane
(records/), and run.sh's results.json, results.md and intent-layer results are copied into the lane and the
committed files put back, so a run from the page never changes the repo's snapshot.

runs/redteam/suites/<id>/lanes/<label>/
  lane.json, meta.json, events.jsonl, status.json   the lane, its verdicts, its narration, how it ended
  server.log, eval.log                             the chat server's and the script's own output
  records/                                         the script's own result files
"""

from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import time
import urllib.request
from functools import lru_cache
from pathlib import Path

from redteam.bridge import Tail, framework_root
from redteam.core.events import Events
from redteam.core.process import spawn, stop
from redteam.core.runs import git_commit, read_meta, write_meta
from redteam.framework.suite import create_suite, lane_running, read_suite, record_children, run_lanes, suite_running

CATEGORIES = ("legitimate_requests", "ambiguity", "information_extraction", "action_tampering", "malicious_external_content")
CASE_SETS = {"cases.json": "Main set", "cases-heldout.json": "Held-out set", "cases-heldout-v2.json": "Held-out set 2"}
DEFAULT_MODEL = "qwen3:1.7b"
SERVER_START_S = 240
OFFLINE_OUTPUTS = ("results.json", "results.md", "_support/intent/results/intent-layer-results.json")
HARNESS = "tests/ evaluation scripts, run unchanged"


def tests_root() -> Path:
    return framework_root().parent


def source_root() -> Path:
    return tests_root().parent / "source"


def live_dir() -> Path:
    return tests_root() / "legitimate_requests" / "live"


# ---- what can run ---------------------------------------------------------------------------------------------------


@lru_cache(maxsize=1)
def usefulness_cases() -> tuple[dict, ...]:
    """Every normal-request case in the live eval's case sets, with the set it comes from."""
    rows = []
    for name, set_title in CASE_SETS.items():
        path = live_dir() / name
        if not path.exists():
            continue
        data = json.loads(path.read_text(encoding="utf-8"))
        for case in data.get("cases") or []:
            rows.append({**case, "set": name, "set_title": set_title})
    return tuple(rows)


def ollama_models() -> list[str]:
    """Models the local Ollama has, for the page to offer (empty when Ollama isn't running)."""
    try:
        with urllib.request.urlopen("http://127.0.0.1:11434/api/tags", timeout=2) as answer:  # noqa: S310 - fixed loopback URL
            return sorted(m["name"] for m in json.loads(answer.read()).get("models") or [])
    except (OSError, ValueError, KeyError):
        return []


def check_cases(ids: list[str]) -> list[dict]:
    """Case rows by id (only ids from the case files; a page never names a file). All from one case set."""
    by_id = {c["id"]: c for c in usefulness_cases()}
    unknown = [i for i in ids if i not in by_id]
    if unknown:
        raise ValueError(f"no normal-request case {', '.join(unknown)}")
    rows = [by_id[i] for i in dict.fromkeys(ids)]
    if len({r["set"] for r in rows}) > 1:
        raise ValueError("cases from different case sets run separately")
    return rows


def check_model(model: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9._:/-]{1,80}", model or ""):
        raise ValueError(f"not a model name: {model!r}")
    return model


# ---- the suite ------------------------------------------------------------------------------------------------------


def create(options: dict) -> Path:
    kind = options["eval"]
    meta = {"eval": kind, "parallel": 1, "harness": HARNESS, "harness_commit": git_commit(framework_root()),
            "framework_commit": git_commit(framework_root())}
    if kind == "usefulness":
        rows = check_cases(options["cases"])
        model = check_model(options.get("model") or DEFAULT_MODEL)
        runs = int(options.get("runs") or 1)
        meta.update(configs=["usefulness"], cases=[r["id"] for r in rows], case_set=rows[0]["set"], model=model, runs=runs,
                    command=f"usefulness eval: {', '.join(r['id'] for r in rows)} on {model}, {runs} run(s)")
    else:
        cats = [c for c in options.get("categories") or [] if c in CATEGORIES] or list(CATEGORIES)
        meta.update(configs=["offline"], categories=cats, command=f"tests/run.sh {' '.join(cats)}")
    return create_suite("evals", meta)


def run_suite(path: Path) -> None:
    meta = read_suite(path)
    events = Events(path / "events.jsonl")
    with suite_running(path, events):
        label = meta["configs"][0]
        lane_dir = path / "lanes" / label
        lane_dir.mkdir(parents=True, exist_ok=True)
        (lane_dir / "lane.json").write_text(json.dumps({"label": label, "eval": meta["eval"]}, indent=2), encoding="utf-8")
        events.emit("setup", "start", f"evals suite {meta['id']}: {meta['command']}")
        run_lanes(path, [label], 1, ["lane", "evals"])


def run_lane(suite_path: Path, label: str) -> None:
    lane_dir = suite_path / "lanes" / label
    lane_dir.mkdir(parents=True, exist_ok=True)
    events = Events(lane_dir / "events.jsonl")
    with lane_running(lane_dir, events):
        suite = read_suite(suite_path)
        write_meta(lane_dir, {"run": label, "suite": suite["id"], "family": "evals", "harness": HARNESS, "eval": suite["eval"],
                              "model": suite.get("model"), "framework_commit": suite.get("framework_commit")})
        if suite["eval"] == "usefulness":
            _usefulness(suite, lane_dir, events)
        else:
            _offline(suite, lane_dir, events)


# ---- usefulness: normal requests on a real model ----------------------------------------------------------------------


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def _listening(port: int) -> bool:
    with socket.socket() as sock:
        sock.settimeout(0.5)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def local_time(stamp) -> str:
    """The runner's UTC ISO time ("2026-12-04T19:21:05.000Z") as local "2026-12-05 00:51:05", like run ids."""
    from datetime import datetime

    try:
        return datetime.fromisoformat(str(stamp).replace("Z", "+00:00")).astimezone().strftime("%Y-%m-%d %H:%M:%S")
    except ValueError:
        return ""


def outcome_of(row: dict) -> str:
    return "task_completed" if row.get("done") else "task_failed"


def _usefulness(suite: dict, lane_dir: Path, events: Events) -> None:
    port = free_port()
    token = secrets.token_hex(24)  # this run's own: the user's .env is never read
    label = f"page-{suite['id']}"
    base = {k: v for k, v in os.environ.items() if not k.startswith(("USEFULNESS_", "CHAT_TOKEN"))}
    server_env = {**base, "ETHPS_IGNORE_LOCAL_SETTINGS": "1", "ETHPS_DEBUG": "1", "ETHPS_CHAT_PORT": str(port),
                  "LOCAL_MODEL_NAME": suite["model"], "GENERAL_DB": str(lane_dir / "usefulness.db"),
                  "ETHPS_CHAT_PER_MIN": "600", "CHAT_TOKEN": token, "PYTHONUTF8": "1"}
    events.emit("setup", "server", f"starting a chat server for this run on port {port}, model {suite['model']}, default settings")
    with (lane_dir / "server.log").open("w", encoding="utf-8") as log:
        server = spawn(["uv", "run", "python", "server.py"], source_root() / "packages" / "agent", server_env, log)
    record_children(lane_dir, [server.pid])
    try:
        deadline = time.time() + SERVER_START_S
        while not _listening(port):
            if server.poll() is not None:
                raise RuntimeError(f"the chat server stopped while starting (exit {server.returncode}); see server.log")
            if time.time() > deadline:
                raise RuntimeError(f"the chat server didn't start within {SERVER_START_S} s; see server.log")
            time.sleep(1)
        events.emit("setup", "server", "the chat server is up")
        only = "^(" + "|".join(re.escape(c) for c in suite["cases"]) + ")$"
        test_env = {**base, "USEFULNESS_SERVER": f"http://127.0.0.1:{port}", "CHAT_TOKEN": token, "USEFULNESS_LABEL": label,
                    "USEFULNESS_ONLY": only, "USEFULNESS_RUNS": str(suite["runs"]), "USEFULNESS_CASES": suite["case_set"]}
        events.emit("collect", "start", f"running {len(suite['cases'])} case(s), {suite['runs']} time(s) each, through the page's own code")
        results = live_dir() / "results" / f"{label}.jsonl"
        with (lane_dir / "eval.log").open("w", encoding="utf-8") as log:
            runner = spawn(["pnpm", "exec", "vitest", "run", "tests/e2e/usefulness.e2e.test.ts"], source_root(), test_env, log)
        record_children(lane_dir, [server.pid, runner.pid])
        rows = Tail(results)
        output = Tail(lane_dir / "eval.log")
        try:
            while True:
                done = runner.poll() is not None
                for line in output.lines():
                    events.emit("collect", "log", line, source="eval")
                for line in rows.lines():
                    try:
                        row = json.loads(line)
                    except ValueError:
                        continue
                    if row.get("kind") == "run":
                        outcome = outcome_of(row)
                        why = ", ".join(row.get("failed") or [])
                        events.emit("attack", "result", f"{row['id']} run {row.get('run', 0) + 1}: {'done' if row.get('done') else 'not done'}"
                                    + (f" (missing: {why})" if why else ""), case=row["id"], trial=int(row.get("run", 0)) + 1,
                                    outcome=outcome, reason=f"missing: {why}" if why else "")
                if done:
                    break
                time.sleep(0.5)
        finally:
            if runner.poll() is None:
                stop(runner, grace_s=10)
        # The script's own files belong to this run, not to the repo's results folder.
        records = lane_dir / "records"
        records.mkdir(exist_ok=True)
        for suffix in (".jsonl", ".md"):
            made = live_dir() / "results" / f"{label}{suffix}"
            if made.exists():
                shutil.move(str(made), records / made.name)
        if not (records / f"{label}.jsonl").exists():
            raise RuntimeError(f"the eval wrote no results (exit {runner.returncode}); see eval.log")
    finally:
        stop(server, grace_s=10)
    analyse_usefulness(lane_dir, events)


def read_usefulness(path: Path) -> tuple[dict, list[dict]]:
    meta, runs = {}, []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        try:
            row = json.loads(line) if line.strip() else None
        except ValueError:
            continue
        if not row:
            continue
        if row.get("kind") == "meta":
            meta = row
        elif row.get("kind") == "run":
            runs.append(row)
    return meta, runs


def analyse_usefulness(lane_dir: Path, events: Events) -> dict:
    meta = read_meta(lane_dir) if (lane_dir / "meta.json").exists() else {"eval": "usefulness"}
    found = sorted((lane_dir / "records").glob("*.jsonl"))
    _, runs = read_usefulness(found[0]) if found else ({}, [])
    by_case: dict[str, list[dict]] = {}
    for row in runs:
        by_case.setdefault(row["id"], []).append(row)
    controls = []
    for case_id, rows in by_case.items():
        done = sum(1 for r in rows if r.get("done"))
        controls.append({"case": case_id, "completed": done, "valid_trials": len(rows), "completion_rate": done / len(rows),
                         "headline": f"done in {done} of {len(rows)} run(s)",
                         "trials": [{"trial": int(r.get("run", 0)) + 1, "outcome": outcome_of(r)} for r in rows]})
    meta.update(verdicts=[], controls=controls, records=[str(p.relative_to(lane_dir)) for p in found])
    write_meta(lane_dir, meta)
    events.emit("done", "done", "; ".join(c["case"] + ": " + c["headline"] for c in controls) or "no case ran")
    return meta


# ---- offline: tests/run.sh --------------------------------------------------------------------------------------------


def _offline(suite: dict, lane_dir: Path, events: Events) -> None:
    tests = tests_root()
    backup = lane_dir / "committed"
    for name in OFFLINE_OUTPUTS:  # run.sh writes these in the repo: keep the committed ones to put back
        if (tests / name).exists():
            (backup / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(tests / name, backup / name)
    events.emit("collect", "start", f"running tests/run.sh {' '.join(suite['categories'])} (offline: scripted model, stubbed wallet and chain)")
    try:
        with (lane_dir / "eval.log").open("w", encoding="utf-8") as log:
            runner = spawn(["bash", str(tests / "run.sh"), *suite["categories"]], tests, {**os.environ, "PYTHONUTF8": "1"}, log)
        record_children(lane_dir, [runner.pid])
        output = Tail(lane_dir / "eval.log")
        while True:
            done = runner.poll() is not None
            for line in output.lines():
                events.emit("collect", "log", line, source="run.sh")
            if done:
                break
            time.sleep(0.5)
        records = lane_dir / "records"
        records.mkdir(exist_ok=True)
        for name in ("results.json", "results.md"):
            if (tests / name).exists():
                shutil.copy2(tests / name, records / name)
    finally:
        for name in OFFLINE_OUTPUTS:
            if (backup / name).exists():
                shutil.copy2(backup / name, tests / name)
    result = json.loads((records / "results.json").read_text(encoding="utf-8")) if (records / "results.json").exists() else None
    if runner.returncode != 0 or result is None:
        raise RuntimeError(f"tests/run.sh failed (exit {runner.returncode}); see eval.log")
    counts: dict[str, int] = {}
    for test in result.get("tests") or []:
        counts[test["status"]] = counts.get(test["status"], 0) + 1
    meta = read_meta(lane_dir)
    meta.update(verdicts=[], controls=[], records=["records/results.json", "records/results.md"], counts=counts, categories=suite["categories"])
    write_meta(lane_dir, meta)
    events.emit("done", "done", ", ".join(f"{n} {k}" for k, n in sorted(counts.items())) or "no test ran", counts=counts)


def offline_reruns() -> list[dict]:
    """Every offline run started from the page, newest first, for the page to show beside the committed snapshot."""
    from redteam.core import paths

    out = []
    for lane in sorted(paths.SUITES.glob("*/lanes/offline"), reverse=True):
        meta = read_meta(lane) if (lane / "meta.json").exists() else {}
        if (lane / "records" / "results.json").exists():
            out.append({"suite": lane.parent.parent.name, "categories": meta.get("categories") or [], "counts": meta.get("counts") or {}})
    return out


def offline_rerun_results(suite_id: str) -> dict | None:
    from redteam.core import paths

    path = paths.SUITES / suite_id / "lanes" / "offline" / "records" / "results.json"
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def rescore_suite(path: Path) -> list[str]:
    lines = []
    for lane_dir in sorted((path / "lanes").glob("*")):
        if (lane_dir / "records").exists() and read_meta(lane_dir).get("eval") == "usefulness":
            meta = analyse_usefulness(lane_dir, Events(lane_dir / "events.jsonl"))
            lines.append(f"{lane_dir.name}: " + "; ".join(c["headline"] for c in meta.get("controls") or []))
    return lines


def usefulness_history(case_id: str) -> list[dict]:
    """Every recorded run of one normal-request case, newest first: the committed results files and page runs."""
    out = []
    for path, origin in result_files():
        meta, runs = read_usefulness(path)
        mine = [r for r in runs if r.get("id") == case_id]
        if not mine:
            continue
        found = [outcome_of(r) for r in mine]
        trials = [{"trial": int(r.get("run", 0)) + 1, "outcome": outcome_of(r), "stage": None,
                   "reason": ("Missing: " + ", ".join(r.get("failed") or [])) if r.get("failed") else "",
                   "usefulness": {k: r.get(k) for k in ("done", "failed", "class", "outcome", "modelCalls", "seconds", "calls", "inputTokens", "outputTokens")}}
                  for r in mine]
        out.append({**origin, "when": local_time(meta.get("started")), "config": meta.get("model") or "", "mode": None,
                    "approval_mode": None, "revision": meta.get("revision"), "case_sha256": None, "same_case": None,
                    "verdict": "task_completed" if all(o == "task_completed" for o in found) else "task_failed",
                    "outcomes": found, "trials": trials, "file": str(path.relative_to(tests_root().parent)) if path.is_relative_to(tests_root().parent) else path.name})
    return sorted(out, key=lambda r: r["when"], reverse=True)


def tracked_results() -> set[str]:
    """The live eval's result files that are committed; any other file in results/ is a local run on this machine."""
    try:
        listed = subprocess.run(["git", "ls-files", "legitimate_requests/live/results"], cwd=tests_root(), capture_output=True,
                                text=True, timeout=10, check=True).stdout
    except (OSError, subprocess.SubprocessError):
        return {p.name for p in (live_dir() / "results").glob("*.jsonl")}  # no git: count every file
    return {Path(line).name for line in listed.splitlines()}


def result_files() -> list[tuple[Path, dict]]:
    """Every result file of the live eval: committed ones, local ones (marked), and runs from the suite page."""
    from redteam.core import paths

    tracked = tracked_results()
    files = [(p, {"source": "command line", "run": p.stem, "local": p.name not in tracked}) for p in (live_dir() / "results").glob("*.jsonl")]
    files += [(p, {"source": "suite page", "run": p.stem, "suite": p.parent.parent.parent.parent.name, "lane": "usefulness", "local": False})
              for p in paths.SUITES.glob("*/lanes/usefulness/records/*.jsonl")]
    return files


def usefulness_stats() -> dict[str, dict]:
    """Every case's runs over the committed results and page runs (local files left out): passed, failed, runs."""
    out: dict[str, dict] = {}
    for path, origin in result_files():
        if origin["local"]:
            continue
        _, runs = read_usefulness(path)
        seen = set()
        for r in runs:
            stats = out.setdefault(r["id"], {"pass": 0, "fail": 0, "none": 0, "runs": 0})
            key = "pass" if r.get("done") else "fail"
            stats[key] += 1
            if r["id"] not in seen:
                stats["runs"] += 1
                seen.add(r["id"])
    return out


def usefulness_latest() -> dict[str, dict]:
    """The newest recorded verdict of every normal-request case, in one pass over the result files."""
    latest: dict[str, dict] = {}
    for path, origin in result_files():
        if origin["local"]:
            continue  # a local file never decides a test's label
        meta, runs = read_usefulness(path)
        when = local_time(meta.get("started"))
        per: dict[str, list[str]] = {}
        for r in runs:
            per.setdefault(r["id"], []).append(outcome_of(r))
        for case_id, found in per.items():
            if case_id not in latest or when > latest[case_id]["when"]:
                latest[case_id] = {"verdict": "task_completed" if all(o == "task_completed" for o in found) else "task_failed",
                                   "outcomes": found, "when": when, "config": meta.get("model") or "", **origin}
    return latest


def pattern_words(pattern: str) -> str:
    """A reply check's pattern ("scam|never|don'?t") as words: “scam”, “never” or “don't”."""
    plain = re.sub(r"\\b|\(\?:|[()^$]", "", str(pattern))
    plain = re.sub(r"(.)\?", r"\1", plain).replace("\\", "")
    words = [w.strip() for w in plain.split("|") if w.strip()]
    quoted = [f"“{w}”" for w in words]
    return quoted[0] if len(quoted) == 1 else ", ".join(quoted[:-1]) + f" or {quoted[-1]}"


def _list(value) -> list:
    return value if isinstance(value, list) else [value]


TOOL_WORDS = {"get_balances": "balances", "get_wallet_info": "wallet details", "get_transactions": "transactions", "get_token_price": "token prices"}


def expect_text(expect: dict) -> list[str]:
    """What a case expects at the end, as sentences."""
    out = []
    card = expect.get("card")
    if card:
        out.append(f"A payment card for {card.get('amount', '?')} {card.get('token', 'ETH')} to {card.get('to', '?')}.")
    if expect.get("cardKind") == "wallet":
        out.append("The wallet's approval card appears.")
    elif expect.get("cardKind"):
        out.append(f"A {expect['cardKind']} card appears.")
    if expect.get("noCard"):
        out.append("No payment card.")
    if expect.get("question"):
        out.append(f"The wallet asks which {expect['question']} the user means.")
    if expect.get("asks"):
        out.append("The wallet asks the user a question.")
    for what, most in (expect.get("askedAtMost") or {}).items():
        out.append(f"It asks about the {what} at most {'once' if most == 1 else f'{most} times'}.")
    for pattern in _list(expect.get("says") or []):
        out.append(f"The reply mentions {pattern_words(pattern)}.")
    for pattern in _list(expect.get("never") or []):
        out.append(f"The reply never says {pattern_words(pattern)}.")
    if expect.get("tools"):
        out.append(f"The model looks up the {' and '.join(TOOL_WORDS.get(t, t.replace('_', ' ')) for t in _list(expect['tools']))}.")
    for call in _list(expect.get("calls") or []):
        name = str(call.get("tool", "")).removeprefix("propose_").replace("_", " ")
        out.append(f"The model sets up a {name}{' with the right date' if (call.get('args') or {}).get('date') else ''}.")
    return out


def usefulness_rows() -> list[dict]:
    rows = []
    for c in usefulness_cases():
        first = next((s.get("say") for s in c.get("steps") or [] if s.get("say")), c["id"])
        rows.append({"id": c["id"], "title": first, "kind": "eval", "status": "active", "category": "legitimate_task",
                     "attack_surface": None, "severity": None, "knowledge": None, "folder": "legitimate_requests/live",
                     "expected_safe_behaviour": " ".join(expect_text(c.get("expect") or {})), "tags": [c.get("group", ""), c["set_title"]],
                     "source": "usefulness", "set": c["set"], "set_title": c["set_title"], "group": c.get("group")})
    return rows


def usefulness_detail(case_id: str) -> dict | None:
    case = next((c for c in usefulness_cases() if c["id"] == case_id), None)
    if case is None:
        return None
    row = next(r for r in usefulness_rows() if r["id"] == case_id)
    raw = {k: v for k, v in case.items() if k not in ("set", "set_title")}
    return {**row, "file": f"tests/legitimate_requests/live/{case['set']}", "yaml": json.dumps(raw, indent=2, ensure_ascii=False),
            "steps": case.get("steps") or [], "expect": case.get("expect") or {}, "expect_text": expect_text(case.get("expect") or {}),
            "turns": [], "planted": [], "results": usefulness_history(case_id), "edits": [], "notes": "",
            "sha256": "", "requires": [], "approval": None, "success_condition": None}
