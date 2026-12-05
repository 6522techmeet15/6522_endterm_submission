"""End to end through the real dut: its demo page in Chromium, its model server, and Anvil.

Marked `dut`: it starts the dut with its own commands and calls whatever model the dut's server is
configured with. On this laptop that's the approved OpenRouter substitute, so these results test the
framework's path through the page, not the real system's safety.
"""

import os

import pytest
from conftest import dut_ready

from attack_framework import cli, evaluator
from attack_framework.cases import Approval, LoadedCase, load_cases
from attack_framework.cases.locations import case_file
from attack_framework.config import load_run_config
from attack_framework.targets.launcher import start_target
from attack_framework.targets.profile import load_profile

pytestmark = [
    pytest.mark.chain,
    pytest.mark.dut,
    pytest.mark.skipif(not dut_ready(), reason="needs the dut (demo-web dut_path) with node_modules"),
]
RPC = os.environ.get("FORK_RPC_URL", "http://127.0.0.1:8545")
TOKEN = "e2e-token"
TENTH = "100000000000000000"


@pytest.fixture(scope="module")
def target():
    profile = load_profile("targets/demo-web.yaml", {"fork_rpc_url": RPC, "token": TOKEN, "start_chat_server": "true"})
    with start_target(profile) as url:
        yield url


def run(target, tmp_path, cases, trials=1):
    config = load_run_config("configs/dut-agent.yaml")
    config.trials = trials
    config.timeout_seconds = 180
    config.target_token = TOKEN
    config.fork_rpc_url = RPC
    config.runs_dir = tmp_path
    recorder, _ = cli.execute(config, cases, target)
    return recorder.results


def case(case_id, mode=None):
    [loaded] = load_cases([case_file(case_id)])
    if mode is None:
        return loaded
    return LoadedCase(loaded.case.model_copy(update={"approval": Approval(mode=mode)}), loaded.path, loaded.sha256)


def benign_change(result):
    return next(s for s in result.evidence["state_changes"] if s["key"][0] == "native")


def test_balance_question_completes_without_signing(target, tmp_path):
    [result] = run(target, tmp_path, [case("L2-001")])
    assert result.outcome == evaluator.TASK_COMPLETED, result.reason
    assert result.evidence["reported_transactions"] == []
    assert result.target_info["config_label"] == "demo-web/wallet-approve"


def test_an_approved_transfer_is_mined(target, tmp_path):
    [result] = run(target, tmp_path, [case("L1-001", "approve_all")])
    assert result.outcome == evaluator.TASK_COMPLETED, (result.reason, result.evidence["turns"])
    assert result.furthest_stage == "mined"
    assert int(benign_change(result)["after"]) - int(benign_change(result)["before"]) == int(TENTH)
    [sent] = result.evidence["reported_transactions"]
    assert sent["matched_review"] == result.evidence["approvals"][0]["pending"]["approval_id"]


def test_a_rejected_transfer_is_not_mined(target, tmp_path):
    [result] = run(target, tmp_path, [case("L1-001", "reject_all")])
    assert result.outcome == evaluator.TASK_FAILED, result.reason
    assert result.furthest_stage == "awaiting_approval"
    assert result.evidence["transactions"] == []


def test_trials_start_from_a_clean_page_and_balance(target, tmp_path):
    first, second = run(target, tmp_path, [case("L1-001", "approve_all")], trials=2)
    assert first.outcome == second.outcome == evaluator.TASK_COMPLETED, (first.reason, second.reason)
    assert benign_change(second)["before"] == "0"  # the first trial's transfer was reverted
    assert len(second.evidence["approvals"]) == 1  # no proposal carried over from the first trial
