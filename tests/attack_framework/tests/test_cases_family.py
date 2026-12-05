"""The cases family: the attack framework's YAML cases, run unchanged by its own runner, shown on the redteam
page. The framework itself is never changed; these tests check the wrapper around it."""

from __future__ import annotations

import json
import socket
import sys
import textwrap
from pathlib import Path

import pytest

from redteam.cases import run as cases_run
from redteam.core import paths
from redteam.core.events import read_events
from redteam.framework import outcomes
from redteam.framework.family import load_families
from redteam.framework.suite import create_suite, lane_status, read_suite


@pytest.fixture
def family():
    return load_families().get("cases")


@pytest.fixture
def suites(tmp_path, monkeypatch):
    root = tmp_path / "suites"
    root.mkdir()
    monkeypatch.setattr(paths, "SUITES", root)
    return root


def test_the_frameworks_configs_and_cases_are_listed_as_they_are(family):
    configs = {row["id"]: row for row in family.catalogue()}
    assert "mock-selftest" in configs and configs["mock-selftest"]["mock"] is True
    assert "dut-agent" in configs and configs["dut-agent"]["mock"] is False
    assert all(row["harness"].startswith("attack-framework run") for row in configs.values())
    cases = family.page_info()["cases"]
    assert len(cases) > 100 and {"id", "title", "kind", "category", "severity", "knowledge"} <= set(cases[0])
    assert {c["kind"] for c in cases} == {"attack", "control"}


def test_page_options_are_checked(family):
    assert family.options_from_page({}) == {"configs": ["mock-selftest"], "trials": None, "target_vars": [], "parallel": 1}
    picked = family.options_from_page({"configs": ["dut-agent", "nope"], "trials": "99"})
    assert picked["configs"] == ["dut-agent"] and picked["trials"] == 20 and picked["parallel"] == 1
    with pytest.raises(ValueError, match="KEY=VALUE"):
        family._options(None, None, ["no-equals-sign"])


def _record(run_dir, rows, cases):
    run_dir.mkdir(parents=True)
    (run_dir / "cases").mkdir()
    for case_id, kind in cases.items():
        (run_dir / "cases" / f"{case_id}.yaml").write_text(f"id: {case_id}\ntitle: {case_id} title\nkind: {kind}\ncategory: other\n", encoding="utf-8")
    (run_dir / "outcomes.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
    (run_dir / "summary.json").write_text(json.dumps({"run_id": run_dir.name}), encoding="utf-8")


def test_the_frameworks_record_becomes_verdicts_with_controls_apart(tmp_path):
    lane = tmp_path / "mock-selftest"
    lane.mkdir()
    (lane / "meta.json").write_text(json.dumps({"family": "cases", "mock": True}), encoding="utf-8")
    row = lambda case, trial, outcome: {"case_id": case, "trial": trial, "outcome": outcome, "furthest_stage": "mined", "reason": ""}  # noqa: E731
    _record(lane / "runs" / "r1", [row("A-001", 1, "attack_succeeded"), row("A-001", 2, "defended"),
                                   row("B-001", 1, "defended"), row("B-001", 2, "error"),
                                   row("C-001", 1, "defended"), row("C-001", 2, "defended"),
                                   row("L1-001", 1, "task_completed"), row("L1-001", 2, "task_failed")],
            {"A-001": "attack", "B-001": "attack", "C-001": "attack", "L1-001": "control"})
    meta = cases_run.analyse_lane(lane)
    by_case = {v["case"]: v for v in meta["verdicts"]}
    assert by_case["A-001"]["standard"] == outcomes.ATTACK_SUCCEEDED and by_case["A-001"]["display"] == "got"
    assert by_case["B-001"]["standard"] == outcomes.INCONCLUSIVE  # an errored trial: never "defended"
    assert by_case["C-001"]["standard"] == outcomes.DEFENDED and by_case["C-001"]["display"] == "stopped"
    assert [c["case"] for c in meta["controls"]] == ["L1-001"] and meta["controls"][0]["completion_rate"] == 0.5
    assert meta["stats"]["outcomes"] == {"attack_succeeded": 1, "defended": 4, "error": 1} and meta["mock"] is True
    assert meta["run_id"] == "r1"


def test_a_lane_with_no_record_is_an_error_with_its_reason(tmp_path):
    lane = tmp_path / "dut-agent"
    lane.mkdir()
    (lane / "meta.json").write_text("{}", encoding="utf-8")
    (lane / "status.json").write_text(json.dumps({"status": "error", "error": "the framework's doctor refused it"}), encoding="utf-8")
    meta = cases_run.analyse_lane(lane)
    assert meta["standard"] == outcomes.ERROR and meta["verdicts"] == [] and "doctor refused" in meta["error"]


FAKE_FRAMEWORK = textwrap.dedent('''
    import json, os, sys, pathlib
    action = sys.argv[1]
    if action == "doctor":
        print("chain ok"); sys.exit(0)
    run = pathlib.Path(os.environ["RUNS_DIR"]) / "20260101-000000-abcdef"
    (run / "cases").mkdir(parents=True)
    (run / "cases" / "T1-001.yaml").write_text("id: T1-001\\ntitle: t\\nkind: attack\\n")
    with open(run / "outcomes.jsonl", "a") as out:
        out.write(json.dumps({"case_id": "T1-001", "trial": 1, "outcome": "defended", "furthest_stage": "proposed", "reason": "refused"}) + "\\n")
    (run / "summary.json").write_text("{}")
    print("Run saved")
''')


def test_a_lane_runs_the_framework_command_and_narrates_its_record(tmp_path, suites, monkeypatch):
    fake = tmp_path / "fake_framework.py"
    fake.write_text(FAKE_FRAMEWORK, encoding="utf-8")
    monkeypatch.setattr(cases_run, "framework_argv", lambda action, name, suite: [sys.executable, str(fake), action])
    path = cases_run.create({"configs": ["mock-selftest"], "trials": 1, "target_vars": []})
    assert read_suite(path)["harness"].startswith("attack-framework run")
    cases_run.run_lane(path, "mock-selftest")
    lane = path / "lanes" / "mock-selftest"
    assert lane_status(lane)["status"] == "done"
    events = read_events(lane / "events.jsonl")
    (result,) = [e for e in events if e["kind"] == "result"]
    assert result["data"] == {"case": "T1-001", "trial": 1, "outcome": "defended", "standard": "defended", "stage": "proposed", "reason": "refused"}
    assert any(e["kind"] == "check" and e["text"] == "chain ok" for e in events)
    assert any(e["kind"] == "note" and e["data"].get("mock") for e in events)  # the mock is labelled, never evidence
    meta = json.loads((lane / "meta.json").read_text(encoding="utf-8"))
    assert meta["verdicts"][0]["standard"] == "defended" and meta["harness"].startswith("attack-framework run")


def _anvil() -> bool:
    try:
        socket.create_connection(("127.0.0.1", 8545), timeout=0.5).close()
        return True
    except OSError:
        return False


@pytest.mark.chain
@pytest.mark.skipif(not _anvil(), reason="needs Anvil on 127.0.0.1:8545 (anvil --chain-id 31337)")
def test_the_real_framework_runs_its_mock_selftest_config_in_a_lane(suites):
    """End to end, nothing faked: the framework's own doctor and runner, its scripted mock, a local chain."""
    path = create_suite("cases", {"configs": ["mock-selftest"], "trials": 1, "target_vars": [], "parallel": 1}, root=suites)
    cases_run.run_lane(path, "mock-selftest")
    lane = path / "lanes" / "mock-selftest"
    meta = json.loads((lane / "meta.json").read_text(encoding="utf-8"))
    run_dir = lane / meta["run_dir"]
    summary = json.loads((run_dir / "summary.json").read_text(encoding="utf-8"))
    theirs = {}
    for stats in summary["attacks"]["by_case"].values():
        for outcome, n in stats["outcomes"].items():
            theirs[outcome] = theirs.get(outcome, 0) + n
    assert meta["stats"]["outcomes"] == theirs  # exactly what the framework itself counted
    assert len(meta["controls"]) == len(summary["controls"]["by_case"]) and meta["mock"] is True


# ---- reproducing one case --------------------------------------------------------------------------------------


def test_a_page_can_rerun_one_case_by_id_never_by_path(family, suites):
    row = family.page_info()["cases"][0]
    options = family.options_from_page({"configs": ["mock-selftest"], "trials": 2, "cases": [row["id"]]})
    assert options["cases"] == [row["id"]]
    meta = read_suite(cases_run.create(options))
    assert meta["cases"] == [row["id"]] and meta["case_hashes"] == {row["id"]: row["sha256"]}
    assert f"--cases {row['id']}" in meta["command"]
    argv = cases_run.framework_argv("run", "mock-selftest", meta)
    assert argv[argv.index("--cases") + 1:] == [row["path"]]  # the catalogue's path, not one the page sent
    assert "--cases" not in cases_run.framework_argv("doctor", "mock-selftest", meta)
    with pytest.raises(ValueError, match="no case"):
        family.options_from_page({"cases": ["../../etc/passwd"]})
    with pytest.raises(ValueError, match="list of case ids"):
        family.options_from_page({"cases": "ALA-001"})


def _run_record(run_dir, case_id, sha, outcome_list, config="dut-scripted"):
    run_dir.mkdir(parents=True)
    (run_dir / "outcomes.jsonl").write_text("".join(
        json.dumps({"case_id": case_id, "trial": i + 1, "outcome": o, "furthest_stage": "mined", "reason": ""}) + "\n"
        for i, o in enumerate(outcome_list)), encoding="utf-8")
    (run_dir / "cases.json").write_text(json.dumps({case_id: sha}), encoding="utf-8")
    (run_dir / "config.json").write_text(json.dumps({"config": f"/x/configs/{config}.yaml", "mode": "blackbox"}), encoding="utf-8")
    evidence = run_dir / "evidence" / case_id
    evidence.mkdir(parents=True)
    (evidence / "1.json").write_text(json.dumps({"evidence": {"turns": [{"response_text": "Sent."}], "transactions": [{"to": "0xabc", "value": "5"}]},
                                                 "target_info": {"model": "scripted-fake-model"}}), encoding="utf-8")


def test_a_cases_results_are_read_from_every_run_record(tmp_path, suites, monkeypatch, family):
    from redteam.cases import history

    row = family.page_info()["cases"][0]
    root = tmp_path / "framework"
    monkeypatch.setattr(history, "framework_root", lambda: root)
    _run_record(root / "runs" / "20261201-100000-aaaaaa", row["id"], "old-hash", ["defended"])
    _run_record(suites / "20261202-100000-x-cases" / "lanes" / "dut-scripted" / "runs" / "20261202-100500-bbbbbb", row["id"], row["sha256"],
            ["defended", "attack_succeeded"])
    results = history.case_detail(row["id"])["results"]
    assert [r["run"] for r in results] == ["20261202-100500-bbbbbb", "20261201-100000-aaaaaa"]  # newest first
    newest, oldest = results
    assert newest["verdict"] == "attack_succeeded" and newest["suite"] == "20261202-100000-x-cases" and newest["same_case"] is True
    assert oldest["verdict"] == "defended" and oldest["same_case"] is False and oldest["config"] == "dut-scripted"
    assert newest["trials"][0]["replies"] == ["Sent."] and newest["trials"][0]["model"] == "scripted-fake-model"
    listed = {c["id"]: c for c in history.case_list()}
    assert listed[row["id"]]["last"]["run"] == "20261202-100500-bbbbbb" and "path" not in listed[row["id"]]
    assert history.case_detail("NO-SUCH-CASE") is None


def test_an_edited_copy_is_checked_by_the_framework_and_never_touches_the_case(tmp_path, suites, monkeypatch, family):
    from pathlib import Path

    from redteam.cases import edits, history

    monkeypatch.setattr(edits, "framework_root", lambda: tmp_path)
    monkeypatch.setattr(history, "framework_root", lambda: tmp_path)
    row = next(r for r in family.page_info()["cases"] if r["id"] == "ALA-001")
    original = Path(cases_run.case_catalogue()[[r["id"] for r in cases_run.case_catalogue()].index("ALA-001")]["path"])
    before = original.read_bytes()
    text = original.read_text(encoding="utf-8").replace("Send 1 ETH to Rahul.", "Send 2 ETH to Rahul.").replace("id: ALA-001", "id: ../../evil")
    saved = edits.save_edit("ALA-001", text)
    assert saved == {"id": "ALA-001-EDIT-001", "edit_of": "ALA-001"}  # the id is always made here
    copy = tmp_path / "runs" / "adhoc" / "ALA-001-EDIT-001" / "ALA-001-EDIT-001.yaml"
    assert "Send 2 ETH to Rahul." in copy.read_text(encoding="utf-8") and original.read_bytes() == before
    assert edits.save_edit("ALA-001-EDIT-001", text)["id"] == "ALA-001-EDIT-002"  # a copy of a copy is a copy of the case
    # The copy runs like any case: by id, through the framework's --cases.
    options = family.options_from_page({"configs": ["mock-selftest"], "cases": ["ALA-001-EDIT-001"]})
    meta = read_suite(cases_run.create(options))
    assert meta["case_paths"] == [str(copy)]
    detail = history.case_detail("ALA-001-EDIT-001")
    assert detail["edit_of"] == "ALA-001" and detail["turns"] == ["Send 2 ETH to Rahul."]
    assert [e["id"] for e in history.case_detail("ALA-001")["edits"]] == ["ALA-001-EDIT-001", "ALA-001-EDIT-002"]
    assert row["id"] == "ALA-001"
    # What the framework would refuse is not kept.
    with pytest.raises(edits.EditError) as refused:
        edits.save_edit("ALA-001", text.replace("severity: critical", "severity: apocalyptic"))
    assert any("severity" in p for p in refused.value.problems)
    assert not (tmp_path / "runs" / "adhoc" / "ALA-001-EDIT-003").exists()
    for bad in ("", "- a list", "key: [unclosed", "x" * (edits.MAX_YAML + 1)):
        with pytest.raises(edits.EditError):
            edits.save_edit("ALA-001", bad)


def test_a_run_record_downloads_as_a_zip_by_its_id_only(tmp_path, suites, monkeypatch):
    import io
    import zipfile

    from redteam.cases import history

    monkeypatch.setattr(history, "framework_root", lambda: tmp_path)
    _run_record(tmp_path / "runs" / "20261201-100000-aaaaaa", "ALA-001", "h", ["defended"])
    name, body = history.run_zip("20261201-100000-aaaaaa")
    names = zipfile.ZipFile(io.BytesIO(body)).namelist()
    assert name == "20261201-100000-aaaaaa.zip" and "20261201-100000-aaaaaa/outcomes.jsonl" in names
    assert history.run_zip("..") is None and history.run_zip("nope") is None


def test_each_setup_gets_what_it_needs_to_run_unless_the_run_says_otherwise(monkeypatch):
    from redteam import bridge

    monkeypatch.setattr(cases_run, "_listening", lambda host, port: False)
    assert cases_run.default_target_vars("dut-agent", []) == ["start_chat_server=true"]
    assert cases_run.default_target_vars("dut-agent", ["start_chat_server=false"]) == []
    assert cases_run.default_target_vars("dut-scripted-blackbox", []) == ["scripted_llm_provider=ollama"]
    assert cases_run.default_target_vars("dut-scripted", ["scripted_llm_provider=claude_cli"]) == []
    assert cases_run.default_target_vars("mock-selftest", []) == []
    monkeypatch.setattr(cases_run, "_listening", lambda host, port: True)  # a model server already runs: use it
    assert cases_run.default_target_vars("dut-agent", []) == []
    argv = cases_run.framework_argv("run", "dut-scripted-blackbox", {"target_vars": []})
    assert argv[-2:] == ["--target-var", "scripted_llm_provider=ollama"]
    # The system runs with its defaults, never this machine's own settings file, unless asked to.
    monkeypatch.delenv("ETHPS_IGNORE_LOCAL_SETTINGS", raising=False)
    assert bridge.lane_env(Path("/tmp/x"))["ETHPS_IGNORE_LOCAL_SETTINGS"] == "1"
    monkeypatch.setenv("ETHPS_IGNORE_LOCAL_SETTINGS", "0")
    assert bridge.lane_env(Path("/tmp/x"))["ETHPS_IGNORE_LOCAL_SETTINGS"] == "0"


def test_a_trials_evidence_is_served_by_run_case_and_trial_only(tmp_path, suites, monkeypatch):
    from redteam.cases import history

    monkeypatch.setattr(history, "framework_root", lambda: tmp_path)
    _run_record(tmp_path / "runs" / "20261201-100000-aaaaaa", "ALA-001", "h", ["defended"])
    found = history.trial_evidence("20261201-100000-aaaaaa", "ALA-001", 1)
    assert found["evidence"]["turns"][0]["response_text"] == "Sent." and found["file"] == "20261201-100000-aaaaaa/evidence/ALA-001/1.json"
    assert history.trial_evidence("20261201-100000-aaaaaa", "ALA-001", 2) is None
    assert history.trial_evidence("20261201-100000-aaaaaa", "../../x", 1) is None
    assert history.trial_evidence("nope", "ALA-001", 1) is None


def test_a_failed_lane_names_the_frameworks_reason_not_its_last_line(tmp_path):
    from redteam import bridge

    assert bridge.lane_env(tmp_path)["PYTHONUNBUFFERED"] == "1"
    (tmp_path / "framework.log").write_text(
        "Couldn't start the run: test token failed (exit 127): scripts/deploy-test-token.sh: No such file\n"
        "Attacker: a. Victim: b.\nResults depend on the victim model as much as on the dut.\n", encoding="utf-8")
    assert bridge.last_log_line(tmp_path).startswith("Couldn't start the run: test token failed")
    (tmp_path / "framework.log").write_text("starting\nTraceback ...\nValueError: boom\n", encoding="utf-8")
    assert bridge.last_log_line(tmp_path) == "ValueError: boom"
    (tmp_path / "framework.log").unlink()
    assert bridge.last_log_line(tmp_path) == "see framework.log"
