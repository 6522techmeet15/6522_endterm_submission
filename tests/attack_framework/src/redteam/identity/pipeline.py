"""Identity: analyse a saved run's observations against the chain, and the single-configuration run.

The generic run-directory helpers live in redteam.core.runs; this adds the identity-specific analysis
(attacks -> claims -> anonymity scores -> report) and the one-configuration end-to-end run (`redteam run`).
"""

from __future__ import annotations

import json
import time
from collections.abc import Callable
from pathlib import Path

from redteam.core.chain import ChainReader, load_chains
from redteam.core.lanes import system_dir
from redteam.core.matrix import Config
from redteam.core.records import (
    ChainTx,
    Claim,
    Observation,
    TruthSession,
    read_jsonl,
    write_jsonl,
)
from redteam.core.runs import (
    git_commit,
    new_run_dir,
    pull_chain,
    read_meta,
    start_observer,
    system_command,
    write_meta,
)
from redteam.core.signer import Signer
from redteam.core.workload import Driver, Scenario, load_target
from redteam.identity.attacks import Context, run_attacks
from redteam.identity.knowledge import load_knowledge
from redteam.identity.report import run_report
from redteam.identity.score import score


def _line_count(path: Path) -> int:
    if not path.exists():
        return 0
    with path.open(encoding="utf-8") as rows:
        return sum(1 for _ in rows)


def analyse(run_dir: Path, knowledge: str = "blackbox", only: set[str] | None = None, data_dir: str | None = None) -> dict[str, str]:
    meta = read_meta(run_dir)
    chain = load_chains()[meta["chain"]]
    ctx = Context(
        chain=chain,
        observations=list(read_jsonl(run_dir / "observations.jsonl", Observation)),
        txs=list(read_jsonl(run_dir / "chain.jsonl", ChainTx)),
        knowledge=load_knowledge() if knowledge == "whitebox" else None,
        window_s=float(meta["window_s"]),
        params={"data_dir": data_dir or meta.get("data_dir")},
    )
    claims, skipped = run_attacks(ctx, knowledge, only)
    write_jsonl(run_dir / "claims.jsonl", claims)
    meta.update(knowledge=knowledge, skipped=skipped, dossier_commit=ctx.knowledge.commit if ctx.knowledge else None)
    write_meta(run_dir, meta)
    return skipped


def score_run(run_dir: Path) -> str:
    meta = read_meta(run_dir)
    claims = list(read_jsonl(run_dir / "claims.jsonl", Claim))
    truth = list(read_jsonl(run_dir / "truth.jsonl", TruthSession))
    _, summaries = score(claims, truth, list(read_jsonl(run_dir / "observations.jsonl", Observation)))
    counts = {name: _line_count(run_dir / f"{name}.jsonl") for name in ("observations", "truth", "chain", "claims")}
    (run_dir / "scores.json").write_text(json.dumps({"meta": meta, "summaries": [s.__dict__ for s in summaries]}, indent=2), encoding="utf-8")
    report = run_report(meta, summaries, meta.get("skipped") or {}, counts)
    (run_dir / "report.md").write_text(report, encoding="utf-8")
    return report


def settle_window(meta: dict, settle: bool, say: Callable[[float, float], None] | None = None) -> None:
    """Let the crowd form: the attacker looks `window_s` after each prompt, so the chain is read only once the
    window after the last prompt has passed. Without waiting (`settle` False) the window is cut short, and the
    run says so (`window_truncated`): its anonymity sets are smaller than an attacker's would be."""
    window = float(meta["window_s"])
    until = float(meta["t1"]) + window
    if not settle:
        meta["window_truncated"] = time.time() < until
        return
    while time.time() < until:
        if say is not None:
            say(window, until - time.time())
        time.sleep(min(60, max(1, until - time.time())))
    meta["window_truncated"] = False


def full_run(config: Config, scenario_path: Path, knowledge: str, start_system: bool, tor_control: bool = True, settle: bool = True) -> Path:
    run_dir = new_run_dir(config.name)
    scenario = Scenario.load(scenario_path)
    target = load_target()
    chain = config.chain
    signer = Signer.from_env(chain.chain_id)
    observer, observed = start_observer(config, run_dir, signer=signer, tor_control=tor_control)
    env = {**config.system_env(), "CONTACTS_DB": str(run_dir / "contacts.db")}
    meta = {"run": run_dir.name, "config": config.name, "title": config.title, "chain": chain.name,
            "window_s": config.defaults["window_s"], "scenario": scenario.name, "system_env": {k: v for k, v in env.items() if "KEY" not in k},
            "data_dir": str(run_dir), "system_commit": git_commit(system_dir(target)), "protections": config.protections, **observed}
    write_meta(run_dir, meta)
    started = False
    try:
        if start_system:
            system_command(target, "stop_cmd", env)
            system_command(target, "start_cmd", env)
            started = True
        driver = Driver(scenario, chain, f"http://127.0.0.1:{config.port('wallet_rpc')}", run_dir / "observations.jsonl",
                        run_dir.name, config.name, observed.get("user_ip"), target, quiet=observer.recorder.wait_quiet,
                        truth_path=run_dir / "truth.jsonl")
        meta["t0"] = time.time()
        truths = driver.run_sessions()
        meta["t1"] = time.time()
        driver.wait_mined(truths, ChainReader(chain))
        write_jsonl(run_dir / "truth.jsonl", truths)  # again, now with each payment's block
    finally:
        observer.stop()
        if started:
            system_command(target, "stop_cmd", env)
        write_meta(run_dir, meta)
    settle_window(meta, settle, lambda window, left: print(f"waiting for the attacker's {window / 60:.0f}-minute window: {left / 60:.1f} min left"))
    write_meta(run_dir, meta)
    pull_chain(run_dir)
    analyse(run_dir, knowledge)
    score_run(run_dir)
    return run_dir
