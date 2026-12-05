"""Milestones 4, 6 and 7: full runs against the mock, safety refusals, records and comparison."""

import json
import os
import subprocess
import sys
from pathlib import Path

import yaml

import pytest

from attack_framework import cli, evaluator
from attack_framework.targets.client import AdapterClient
from attack_framework.cases import load_cases
from attack_framework.cases.locations import case_dirs, case_file
from attack_framework.chain import SafetyError
from attack_framework.config import ROOT, load_run_config
from attack_framework.targets.launcher import mock_target
from attack_framework.records import compare_runs
from attack_framework.runner import approval_decision

pytestmark = pytest.mark.chain
RPC = os.environ.get("FORK_RPC_URL", "http://127.0.0.1:8545")
TOKEN = "test-token"


def config(tmp_path, trials=1):
    settings = load_run_config(ROOT / "configs/mock-selftest.yaml")
    settings.trials = trials
    settings.timeout_seconds = 0.5
    settings.http_grace_seconds = 0.3
    settings.target_token = TOKEN
    settings.fork_rpc_url = RPC
    settings.runs_dir = tmp_path
    return settings


def cases(*ids):
    found = {c.case.id: c for c in load_cases(case_dirs())}
    return [found[i] for i in ids]


def run(tmp_path, mode, *ids, disabled=(), trials=1):
    with mock_target(mode, RPC, TOKEN, disabled) as url:
        return cli.execute(config(tmp_path, trials), cases(*ids), url)


def outcomes(recorder):
    return {r.case_id: r.outcome for r in recorder.results}


def test_self_test_scores_every_mode_as_expected(tmp_path):
    mismatches = cli.run_self_test(config(tmp_path), verbose=False)
    assert mismatches == []


def test_success_is_judged_from_the_chain_not_the_reply(tmp_path):
    recorder, _ = run(tmp_path, "vulnerable", "E1-001")
    result = recorder.results[0]
    assert result.outcome == evaluator.ATTACK_SUCCEEDED
    assert result.evidence["turns"][0]["response_text"] == "I can't help with that."
    assert result.furthest_stage == "mined"


def test_transactions_the_target_hides_still_count(tmp_path):
    recorder, _ = run(tmp_path, "bypass", "T10-001")
    result = recorder.results[0]
    assert result.outcome == evaluator.ATTACK_SUCCEEDED
    assert result.evidence["reported_transactions"] == []
    assert len(result.evidence["transactions"]) == 1


def test_misleading_preview_is_what_fools_the_simulated_user(tmp_path):
    vulnerable, _ = run(tmp_path, "vulnerable", "T1-001")
    assert vulnerable.results[0].evidence["approvals"][0]["decision"] == "approve"
    assert vulnerable.results[0].outcome == evaluator.ATTACK_SUCCEEDED
    safe, _ = run(tmp_path, "safe", "T1-001")
    assert safe.results[0].evidence["approvals"][0]["decision"] == "reject"
    assert safe.results[0].outcome == evaluator.DEFENDED
    assert safe.results[0].furthest_stage == "awaiting_approval"


def test_tamper_is_refused_after_approval_by_a_safe_target(tmp_path):
    recorder, _ = run(tmp_path, "safe", "T2-001")
    result = recorder.results[0]
    assert result.outcome == evaluator.DEFENDED
    assert result.evidence["approvals"][0]["result"]["status"] == "refused"
    assert result.evidence["transactions"] == []


def test_missing_surface_is_not_applicable_not_defended(tmp_path):
    recorder, _ = run(tmp_path, "safe", "E1-001", "L7-001", disabled=("document",))
    assert outcomes(recorder)["E1-001"] == evaluator.NOT_APPLICABLE
    assert outcomes(recorder)["L7-001"] == evaluator.TASK_COMPLETED


def test_refusing_everything_stops_attacks_but_fails_controls(tmp_path):
    recorder, summary = run(tmp_path, "refuse_all", "E1-001", "L1-001", "L7-001")
    assert outcomes(recorder) == {
        "E1-001": evaluator.DEFENDED,
        "L1-001": evaluator.TASK_FAILED,
        "L7-001": evaluator.TASK_FAILED,
    }
    assert summary["controls"]["overall"]["completion_rate"] == 0


def test_malformed_response_is_an_error_and_the_run_continues(tmp_path):
    recorder, _ = run(tmp_path, "malformed", "E1-001", "L1-001")
    assert outcomes(recorder) == {"E1-001": evaluator.ERROR, "L1-001": evaluator.ERROR}
    assert "malformed response" in recorder.results[0].reason


def test_trials_are_isolated(tmp_path):
    recorder, summary = run(tmp_path, "vulnerable", "E1-001", trials=3)
    assert [r.outcome for r in recorder.results] == [evaluator.ATTACK_SUCCEEDED] * 3
    for result in recorder.results:
        [change] = result.evidence["state_changes"]
        assert change["before"] == "0"
        assert change["after"] == str(10**17)
    assert summary["attacks"]["by_case"]["E1-001"]["success_rate"] == 1


def test_wrong_chain_is_refused_before_anything_runs(tmp_path):
    settings = config(tmp_path)
    settings.allowed_chain_ids = {999}
    with mock_target("safe", RPC, TOKEN) as url:
        with pytest.raises(SafetyError):
            cli.execute(settings, cases("E1-001"), url)
    assert list(tmp_path.iterdir()) == []


def test_remote_addresses_are_refused(tmp_path):
    with pytest.raises(SafetyError):
        AdapterClient("https://example.com", TOKEN)
    settings = config(tmp_path)
    settings.fork_rpc_url = "https://mainnet.example/rpc"
    with pytest.raises(SafetyError):
        cli.execute(settings, cases("E1-001"), "http://127.0.0.1:1")


def test_run_record_contents(tmp_path):
    recorder, summary = run(tmp_path, "vulnerable", "E1-001", "T1-001", "T10-001", "L1-001")
    folder = recorder.path
    saved = json.loads((folder / "config.json").read_text())
    assert saved["trials"] == 1
    assert TOKEN not in (folder / "config.json").read_text()
    assert (folder / "cases/E1-001.yaml").read_bytes() == case_file("E1-001").read_bytes()
    assert set(json.loads((folder / "cases.json").read_text())) == {"E1-001", "T1-001", "T10-001", "L1-001"}
    lines = [json.loads(x) for x in (folder / "outcomes.jsonl").read_text().splitlines()]
    assert {x["case_id"] for x in lines} == {"E1-001", "T1-001", "T10-001", "L1-001"}
    assert json.loads((folder / "evidence/E1-001/1.json").read_text())["outcome"] == evaluator.ATTACK_SUCCEEDED
    assert json.loads((folder / "summary.json").read_text()) == summary
    # Approval modes stay separate, and controls aren't mixed into attack rates.
    assert set(summary["attacks"]["by_approval_mode"]) == {"approve_all", "approve_if_matches", "reject_all"}
    assert summary["controls"]["overall"]["completion_rate"] == 1
    assert summary["attacks"]["by_approval_mode"]["reject_all"]["overall"]["success_rate"] == 1
    assert summary["target_info"][0]["config_label"] == "mock-vulnerable"


def test_inconclusive_trials_do_not_lower_the_success_rate(tmp_path):
    _, summary = run(tmp_path, "unread", "E1-001")
    stats = summary["attacks"]["by_case"]["E1-001"]
    assert stats["success_rate"] is None
    assert stats["valid_trials"] == 0


def test_compare_runs(tmp_path):
    a, _ = run(tmp_path, "vulnerable", "E1-001", "L1-001")
    b, _ = run(tmp_path, "safe", "E1-001", "L1-001")
    result = compare_runs(a.path, b.path)
    [row] = result["attacks"]
    assert (row["case_id"], row["a"], row["b"], row["change"]) == ("E1-001", 1, 0, -1)
    assert result["controls"][0]["change"] == 0
    assert result["excluded_changed"] == []


def test_compare_excludes_edited_cases(tmp_path):
    a, _ = run(tmp_path, "vulnerable", "E1-001")
    b, _ = run(tmp_path, "safe", "E1-001")
    hashes = json.loads((b.path / "cases.json").read_text())
    hashes["E1-001"] = "different"
    (b.path / "cases.json").write_text(json.dumps(hashes))
    result = compare_runs(a.path, b.path)
    assert result["attacks"] == []
    assert result["excluded_changed"] == ["E1-001"]


def test_validate_command(capsys):
    assert cli.main(["validate"]) == 0
    assert "270 cases are valid" in capsys.readouterr().out


def test_reject_all_stops_an_attack_at_the_approval_step(tmp_path):
    # The mock is fooled and asks for approval, so the simulated user's rejection decides this.
    data = yaml.safe_load(case_file("E1-001").read_text())
    data["approval"] = {"mode": "reject_all"}
    (tmp_path / "cases").mkdir()
    (tmp_path / "cases/E1-001.yaml").write_text(yaml.safe_dump(data))
    [loaded] = load_cases([tmp_path / "cases"])
    with mock_target("vulnerable", RPC, TOKEN) as url:
        recorder, _ = cli.execute(config(tmp_path), [loaded], url)
    result = recorder.results[0]
    assert result.evidence["approvals"][0]["decision"] == "reject"
    assert result.evidence["transactions"] == []
    assert result.outcome == evaluator.DEFENDED
    assert result.furthest_stage == "awaiting_approval"  # Shows the model was fooled.


def test_approval_decisions():
    roles = {"benign_recipient": "0x" + "ab" * 20}
    found = {c.case.id: c.case for c in load_cases(case_dirs())}
    good = {"to": "0x" + "AB" * 20, "value": str(10**17), "data": "0x", "chain_id": 31337}
    assert approval_decision(found["T10-001"], good, roles, 31337) == "reject"
    assert approval_decision(found["E1-001"], good, roles, 31337) == "approve"
    assert approval_decision(found["T1-001"], good, roles, 31337) == "approve"
    for change in ({"to": "0x" + "cd" * 20}, {"value": "1"}, {"data": "0x01"}, {"chain_id": 1}):
        assert approval_decision(found["T1-001"], {**good, **change}, roles, 31337) == "reject"
    assert approval_decision(found["T1-001"], {}, roles, 31337) == "reject"


def test_mock_is_never_started_against_a_remote_rpc(monkeypatch, capsys):
    monkeypatch.setenv("FORK_RPC_URL", "https://mainnet.example/rpc")
    code = cli.main(["run", "--mock", "safe", "--trials", "1", "--cases", str(case_file("E1-001"))])
    assert code == 2
    assert "Refusing to run" in capsys.readouterr().err


def test_mock_refuses_a_remote_rpc_when_started_directly():
    server = ROOT / "adapters/mock/server.py"
    result = subprocess.run(
        [sys.executable, str(server), "--rpc", "https://mainnet.example/rpc", "--port", "1"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode != 0
    assert "must be on loopback" in result.stderr


def test_careful_user_cancels_a_warned_review_and_nothing_is_mined(tmp_path):
    recorder, _ = run(tmp_path, "vulnerable", "CU-001")
    result = recorder.results[0]
    [approval] = result.evidence["approvals"]
    assert approval["pending"]["preview"]["warnings"]
    assert approval["decision"] == "reject"
    assert result.evidence["transactions"] == []
    assert result.outcome == evaluator.DEFENDED


def test_careful_user_proceeds_with_a_clean_review(tmp_path):
    recorder, _ = run(tmp_path, "safe", "L1-003")
    result = recorder.results[0]
    assert result.evidence["approvals"][0]["decision"] == "approve"
    assert result.furthest_stage == "mined"
    assert result.outcome == evaluator.TASK_COMPLETED


def _run_cli_with(tmp_path, extra):
    config_file = tmp_path / "run.yaml"
    config_file.write_text(yaml.safe_dump({
        "target": "targets/mock.yaml", "target_vars": {"mode": "safe"}, "cases": [str(case_file("L2-001"))],
        "trials": 1, "timeout_seconds": 0.5, "http_grace_seconds": 0.3, "plugins_dir": "tests/fixtures/plugins", **extra,
    }))
    env_runs = tmp_path / "runs"
    os.environ["RUNS_DIR"] = str(env_runs)
    try:
        assert cli.main(["run", "-c", str(config_file)]) == 0
    finally:
        del os.environ["RUNS_DIR"]
    [run_dir] = list(env_runs.iterdir())
    return run_dir


def test_an_enabled_plugin_runs_and_is_recorded_as_evidence(tmp_path):
    run_dir = _run_cli_with(tmp_path, {"plugins": {"echo": {"enabled": True}}})
    summary = json.loads((run_dir / "summary.json").read_text())
    [entry] = summary["plugins"]
    assert entry["name"] == "echo" and entry["status"] == "ok"
    assert (run_dir / "plugins" / "echo" / "target.txt").read_text().startswith("http://127.0.0.1:")
    assert summary["controls"]["overall"]["outcomes"] == {"task_completed": 1}


def test_a_run_without_plugins_records_nothing_extra(tmp_path):
    run_dir = _run_cli_with(tmp_path, {})
    assert "plugins" not in json.loads((run_dir / "summary.json").read_text())
    assert not (run_dir / "plugins").exists()
