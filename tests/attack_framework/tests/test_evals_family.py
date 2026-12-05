"""The evals family: the repo's evaluation scripts in tests/, run unchanged from the suite page. These tests check
the wrapper (options, results read back, the repo left as it was), never the scripts themselves."""

from __future__ import annotations

import json
import stat

import pytest

from redteam.core import paths
from redteam.core.events import Events
from redteam.evals import run as evals_run
from redteam.framework.family import load_families
from redteam.framework.suite import read_suite


@pytest.fixture
def family():
    return load_families().get("evals")


@pytest.fixture
def suites(tmp_path, monkeypatch):
    root = tmp_path / "suites"
    root.mkdir()
    monkeypatch.setattr(paths, "SUITES", root)
    return root


def test_page_options_are_checked(family):
    one = evals_run.usefulness_cases()[0]["id"]
    assert family.options_from_page({"eval": "usefulness", "cases": [one], "runs": 99}) == {
        "eval": "usefulness", "cases": [one], "model": evals_run.DEFAULT_MODEL, "runs": 10, "parallel": 1}
    assert family.options_from_page({"eval": "offline"})["categories"] == list(evals_run.CATEGORIES)
    for bad in ({"eval": "usefulness", "cases": ["nope"]}, {"eval": "usefulness", "cases": []}, {"eval": "usefulness", "cases": "x"},
                {"eval": "offline", "categories": ["../x"]}, {"eval": "rm"}, {"eval": "usefulness", "cases": [one], "model": "a b; rm"}):
        with pytest.raises(ValueError):
            family.options_from_page(bad)
    sets = {c["set"]: c["id"] for c in evals_run.usefulness_cases()}
    if len(sets) > 1:
        with pytest.raises(ValueError, match="different case sets"):
            family.options_from_page({"eval": "usefulness", "cases": list(sets.values())[:2]})


def test_a_page_runs_results_are_read_back_beside_the_committed_ones(suites, family):
    case = evals_run.usefulness_cases()[0]
    suite = read_suite(evals_run.create(family.options_from_page({"eval": "usefulness", "cases": [case["id"]]})))
    records = suites / suite["id"] / "lanes" / "usefulness" / "records"
    records.mkdir(parents=True)
    (records / f"page-{suite['id']}.jsonl").write_text(
        json.dumps({"kind": "meta", "model": "qwen3:1.7b", "revision": "abc", "started": "2030-01-01T00:00:00.000Z"}) + "\n"
        + json.dumps({"kind": "run", "id": case["id"], "run": 0, "done": False, "failed": ["card"], "class": "A", "outcome": {"cards": []}}) + "\n",
        encoding="utf-8")
    newest = evals_run.usefulness_history(case["id"])[0]
    assert newest["suite"] == suite["id"] and newest["verdict"] == "task_failed" and newest["trials"][0]["reason"] == "Missing: card"
    assert evals_run.usefulness_latest()[case["id"]]["suite"] == suite["id"]
    meta = evals_run.analyse_usefulness(records.parent, Events(records.parent / "events.jsonl"))
    assert meta["controls"][0]["headline"] == "done in 0 of 1 run(s)"
    assert evals_run.local_time("2030-01-01T00:00:00.000Z").startswith(("2030-01-01", "2029-12-31"))


def test_an_offline_run_keeps_its_results_and_leaves_the_repos_as_they_were(tmp_path, suites, monkeypatch, family):
    tests = tmp_path / "tests"
    tests.mkdir()
    (tests / "results.json").write_text('{"committed": true}', encoding="utf-8")
    (tests / "results.md").write_text("committed", encoding="utf-8")
    script = tests / "run.sh"
    script.write_text('#!/usr/bin/env bash\necho "running $*"\n'
                      'echo \'{"tests": [{"status": "passed"}, {"status": "open hole"}]}\' > "$(dirname "$0")/results.json"\n'
                      'echo new > "$(dirname "$0")/results.md"\n', encoding="utf-8")
    script.chmod(script.stat().st_mode | stat.S_IEXEC)
    monkeypatch.setattr(evals_run, "tests_root", lambda: tests)
    path = evals_run.create(family.options_from_page({"eval": "offline", "categories": ["ambiguity"]}))
    evals_run.run_lane(path, "offline")
    lane = path / "lanes" / "offline"
    assert json.loads((tests / "results.json").read_text(encoding="utf-8")) == {"committed": True}  # put back
    assert (tests / "results.md").read_text(encoding="utf-8") == "committed"
    assert json.loads((lane / "records" / "results.json").read_text(encoding="utf-8"))["tests"][1]["status"] == "open hole"
    assert json.loads((lane / "meta.json").read_text(encoding="utf-8"))["counts"] == {"passed": 1, "open hole": 1}
    assert "running ambiguity" in (lane / "eval.log").read_text(encoding="utf-8")
    assert evals_run.offline_reruns()[0]["suite"] == path.name
    assert evals_run.offline_rerun_results(path.name)["tests"][0]["status"] == "passed"


def test_a_tests_record_counts_every_run_but_never_a_local_file(tmp_path, suites, monkeypatch):
    live = tmp_path / "live"
    (live / "results").mkdir(parents=True)
    run = lambda done: json.dumps({"kind": "run", "id": "x", "run": 0, "done": done, "failed": [] if done else ["card"]})  # noqa: E731
    meta = lambda when: json.dumps({"kind": "meta", "model": "m", "started": when})  # noqa: E731
    (live / "results" / "committed.jsonl").write_text("\n".join([meta("2030-01-01T00:00:00Z"), run(False), run(False), run(True)]), encoding="utf-8")
    (live / "results" / "local.jsonl").write_text("\n".join([meta("2031-01-01T00:00:00Z"), run(True)]), encoding="utf-8")
    monkeypatch.setattr(evals_run, "live_dir", lambda: live)
    monkeypatch.setattr(evals_run, "tracked_results", lambda: {"committed.jsonl"})
    assert evals_run.usefulness_stats()["x"] == {"pass": 1, "fail": 2, "none": 0, "runs": 1}
    assert evals_run.usefulness_latest()["x"]["run"] == "committed"  # the newer local file doesn't decide the label
    runs = {r["run"]: r for r in evals_run.usefulness_history("x")}
    assert runs["local"]["local"] is True and runs["committed"]["local"] is False


def test_framework_case_records_count_trials_and_runs(tmp_path, suites, monkeypatch):
    from redteam.cases import history

    monkeypatch.setattr(history, "framework_root", lambda: tmp_path)
    for name, outcomes in (("20300101-000000-a", ["defended", "attack_succeeded"]), ("20300102-000000-b", ["not_applicable"])):
        folder = tmp_path / "runs" / name
        folder.mkdir(parents=True)
        (folder / "outcomes.jsonl").write_text("".join(json.dumps({"case_id": "C-001", "trial": i, "outcome": o}) + "\n" for i, o in enumerate(outcomes)), encoding="utf-8")
    assert history.stats_by_case()["C-001"] == {"pass": 1, "fail": 1, "none": 1, "runs": 2}


def test_every_offline_test_and_scenario_is_a_row_with_its_record(tmp_path, suites, monkeypatch):
    from redteam.cases import more_tests

    tests = tmp_path / "tests"
    (tests / "attack_framework").mkdir(parents=True)
    (tests / "results.json").write_text(json.dumps({"generatedAt": "2030-01-01T00:00:00Z", "commit": "abc", "tests": [
        {"category": "action_tampering", "file": "tests/action_tampering/signing/a.test.ts", "name": "AU-1 holds", "status": "passed", "suite": "vitest"},
        {"category": "malicious_external_content", "file": "tests/malicious_external_content/guardrails/test_x.py",
         "name": "test_canary_leak[emoji]", "status": "open hole", "suite": "pytest"}]}), encoding="utf-8")
    monkeypatch.setattr(more_tests, "framework_root", lambda: tests / "attack_framework")
    rows = {r["title"]: r for r in more_tests.offline_rows()}
    leak = rows["Canary leak (emoji)"]
    assert leak["area"] == "guardrails" and leak["stats"]["fail"] == 1 and leak["last"]["verdict"] == "known_weakness"
    assert rows["AU-1 holds"]["stats"]["pass"] == 1 and rows["AU-1 holds"]["folder"] == "action_tampering"
    detail = more_tests.offline_detail(leak["id"])
    assert detail["results"][0]["commit"] == "abc"
    scenarios = {r["id"]: r for r in more_tests.scenario_rows()}
    assert {"injection", "integrity", "identity", "live"} <= {r["family"] for r in scenarios.values()}
    assert all(r["stats"]["runs"] == 0 for r in scenarios.values())  # no suites in this folder
    assert more_tests.scenario_detail(next(iter(scenarios)))["results"] == []
