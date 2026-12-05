"""The identity suite: every configuration at once, one lane each, narrated for the suite page.

  redteam identity run                     the runner: preflight, lane wallets, one process per lane, then the
                                           protection credit across lanes (analyse.credit_suite)
  redteam lane identity <suite> <C3>       one lane: its own system (chat server + page on its own ports), its own
                                           observer doors, its own wallet and recipients; drives the chat sessions,
                                           waits for the crowd, pulls the chain, runs every attack, scores

runs/redteam/suites/<id>/
  suite.json, scenarios/, scenarios.json   what was asked, the exact command, commits, status; the scenario as run
  events.jsonl          the suite's own events (preflight, funding, the protection credit)
  lanes/<config>/       a normal run directory (observations, truth, chain, claims, scores, report)
                        plus events.jsonl, the lane's narration, status.json, and the system's logs

Every lane uses its own wallet and recipients, so one lane's payments are just part of the crowd for
the others, as other people's payments would be.
"""

from __future__ import annotations

import json
import os
import secrets
import subprocess
import time
from decimal import Decimal
from pathlib import Path

from redteam.core.chain import Chain, ChainReader
from redteam.core.events import Events
from redteam.core.lanes import (
    Lane,
    blocked_by,
    derive_key,
    derived_address,
    emit_checks,
    fund_lanes,
    lane_env,
    lane_ports,
    main_keys,
    preflight,
    require_free_ports,
    start_system,
    system_dir,
    wallet_needs,
)
from redteam.core.matrix import get_config, load_matrix
from redteam.core.narrate import FeedFilter, describe
from redteam.core.observe import Identity, Observer, Recorder, public_ip
from redteam.core.paths import IDENTITY_DATA, ROOT
from redteam.core.process import stop_all
from redteam.core.records import Observation, write_jsonl
from redteam.core.runs import git_commit, read_meta, write_meta
from redteam.core.signer import Signer
from redteam.core.tor import TorControl, TorControlError
from redteam.core.workload import Driver, Scenario, WorkloadSpec, load_target
from redteam.framework.scenarios import from_snapshot, load_one, snapshot
from redteam.framework.suite import (
    create_suite,
    lane_running,
    read_suite,
    run_lanes,
    suite_running,
    update_lane,
)
from redteam.identity.analyse import analyse_lane, credit_suite
from redteam.identity.pipeline import settle_window

SCENARIOS = IDENTITY_DATA / "scenarios"
DEFAULT_SCENARIO = SCENARIOS / "default.yaml"
GAS_PER_PAYMENT_ETH = 0.0003  # a generous Sepolia transfer fee, for what a lane with its own key must hold


def scenario_file(ref: str | Path) -> Path:
    """A scenario by name (`default`, `demo.yaml`: one of identity/data/scenarios/) or by path."""
    path = Path(ref)
    if path.is_file():
        return path
    named = SCENARIOS / f"{path.stem}.yaml"
    if named.is_file():
        return named
    raise FileNotFoundError(f"no identity scenario {str(ref)!r}; have {', '.join(p.stem for p in sorted(SCENARIOS.glob('*.yaml')))}")


def plan_lanes(config_names: list[str], spec: WorkloadSpec, base_port: int) -> list[Lane]:
    """One wallet per lane: LINKABILITY_WALLET_KEYS[i] when enough keys are given, else a key derived
    from the first one (funded from it before the lanes start). Recipients are derived per lane."""
    keys = main_keys()
    if not keys:
        raise RuntimeError("set LINKABILITY_WALLET_KEYS in .env (a Sepolia test key with test ETH)")
    names = [c.name for c in spec.contacts]
    lanes = []
    for i, name in enumerate(config_names):
        own = len(keys) >= len(config_names)
        key = keys[i] if own else derive_key(keys[0], f"lane:{name}")
        contacts = {n: derived_address(keys[0], f"recipient:{name}:{n}") for n in names}
        ports = lane_ports(i, base_port)
        config = get_config(name).with_ports({k: ports[k] for k in ("model_provider", "app_rpc", "wallet_rpc")})
        lanes.append(Lane(config, i, ports, key, contacts, funded_from_main=not own))
    return lanes


def scenario_spend_eth(spec: WorkloadSpec) -> float:
    """What one pass of the scenario pays out, gas included, with a margin: what a lane with its own key spends."""
    scenario = Scenario.from_spec(spec, {c.name: "0x" + "00" * 20 for c in spec.contacts})
    total = 0.0
    for session in scenario.render():
        for turn in session.turns:
            if turn.prompt.pay_to is None:
                continue
            total += GAS_PER_PAYMENT_ETH + (float(Decimal(turn.value)) if turn.value and turn.prompt.asset.upper() == "ETH" else 0.0)
    return round(total * 1.3, 4)


# ---- the runner -----------------------------------------------------------------------------------------


def create_identity_suite(config_names: list[str], scenario: Path, knowledge: str, parallel: int, settle: bool) -> Path:
    loaded = load_one(scenario, WorkloadSpec)
    target = load_target()
    path = create_suite("identity", {
        "configs": config_names, "scenario": loaded.name, "knowledge": knowledge, "parallel": parallel, "settle": settle,
        "command": f"redteam identity run --configs {' '.join(config_names)} --scenario {loaded.name} --knowledge {knowledge} "
                   f"--parallel {parallel}" + ("" if settle else " --no-settle"),
        "system_commit": git_commit(system_dir(target)), "harness_commit": git_commit(ROOT),
    })
    snapshot(path, [loaded])
    return path


def run_suite(path: Path) -> None:
    meta = read_suite(path)
    events = Events(path / "events.jsonl")
    with suite_running(path, events):
        names: list[str] = meta["configs"]
        spec = from_snapshot(path, meta["scenario"], WorkloadSpec).spec
        target = load_target()
        events.emit("setup", "start", f"suite {meta['id']}: {len(names)} configurations, up to {meta['parallel']} at once")
        lanes = plan_lanes(names, spec, int(target["lanes"]["base_port"]))
        fund_eth = float(lanes[0].config.defaults.get("fund_eth", 0.01))
        spend = scenario_spend_eth(spec)

        def budget(lane: Lane) -> float:
            return fund_eth if lane.funded_from_main else spend

        checks = preflight(names, needs=lambda runnable: wallet_needs([lane for lane in lanes if lane.config.name in runnable], budget))
        emit_checks(checks, events)
        runnable = [lane for lane in lanes if not blocked_by(checks, lane.config.name)]
        for lane in lanes:
            lane_dir = path / "lanes" / lane.config.name
            lane_dir.mkdir(parents=True, exist_ok=True)
            (lane_dir / "lane.json").write_text(json.dumps(lane.info(), indent=2), encoding="utf-8")
            missing = blocked_by(checks, lane.config.name)
            if missing:
                Events(lane_dir / "events.jsonl").emit("blocked", "blocked", f"not run: missing {', '.join(missing)}", missing=missing)
                update_lane(path, lane.config.name, status="blocked", error=f"missing {', '.join(missing)}")
        if not runnable:
            raise RuntimeError("no configuration can run: see the preflight checks")
        require_free_ports(runnable)
        fund_lanes(runnable, lanes[0].config.chain, fund_eth, events)
        run_lanes(path, [lane.config.name for lane in runnable], int(meta["parallel"]), ["lane", "identity"])
        credit_suite(path, events)


# ---- one lane ---------------------------------------------------------------------------------------


def run_lane(suite_path: Path, config_name: str) -> None:
    lane_dir = suite_path / "lanes" / config_name
    events = Events(lane_dir / "events.jsonl")
    with lane_running(lane_dir, events):
        _run_lane(suite_path, config_name, lane_dir, events)


def _run_lane(suite_path: Path, config_name: str, lane_dir: Path, events: Events) -> None:
    suite = read_suite(suite_path)
    target = load_target()
    spec = from_snapshot(suite_path, suite["scenario"], WorkloadSpec).spec
    lanes = {lane.config.name: lane for lane in plan_lanes(suite["configs"], spec, int(target["lanes"]["base_port"]))}
    lane = lanes[config_name]
    config, chain = lane.config, lane.config.chain
    processes: list[subprocess.Popen] = []
    observer = None
    control = None
    try:
        require_free_ports([lane])
        on = [p for p, v in config.protections.items() if v]
        events.emit("setup", "start", f"{config.name}: {config.title}" + (f" ({', '.join(p.replace('_', ' ') for p in on)})" if on else " (no privacy protection)"),
                    protections=config.protections, wallet=lane.wallet)
        # The observer doors, recording what each outside party receives.
        feed = FeedFilter()

        def observed(obs: Observation) -> None:
            if feed.keep(obs):
                events.emit("collect", "observed", describe(obs), vantage=obs.vantage, observer=obs.observer, ip=obs.source.ip,
                            ip_kind=obs.source.kind, ip_exact=obs.source.exact, account=obs.account, method=obs.method, obs=obs.id)

        recorder = Recorder(lane_dir / "observations.jsonl", f"{suite['id']}-{config_name}", config_name, on_write=observed)
        if any((d.seen or d.route).kind == "tor" for d in config.doors()) and int(config.defaults.get("tor_control_port") or 0):
            try:
                control = TorControl(port=int(config.defaults["tor_control_port"]), password=os.environ.get("TOR_CONTROL_PASSWORD"))
            except (OSError, TorControlError):
                control = None
        identity = Identity(public_ip(), control, config.defaults["tor_socks"])
        doors = config.doors(Signer([lane.key], chain.chain_id))
        observer = Observer(doors, recorder, identity)
        observer.start()
        for door in doors:
            events.emit("setup", "door", f"observer for {door.vantage.replace('_', ' ')} on :{door.port}, forwarding to {door.observer} "
                                         f"({'what it sees: ' + (door.seen or door.route).kind})", vantage=door.vantage)
        write_meta(lane_dir, {"run": lane_dir.name, "suite": suite["id"], "family": "identity", "config": config.name, "title": config.title,
                              "chain": chain.name, "window_s": config.defaults["window_s"], "scenario": suite["scenario"], "data_dir": str(lane_dir),
                              "user_ip": identity.public_ip, "tor_control": control is not None, "wallet": lane.wallet,
                              "funded_from_main": lane.funded_from_main, "protections": config.protections,
                              "system_commit": suite.get("system_commit"), "harness_commit": suite.get("harness_commit")})

        # The system, with this lane's settings and ports.
        token = secrets.token_hex(16)
        env = lane_env(lane, lane_dir, token)
        events.emit("setup", "system", "starting this lane's chat server and page")
        processes = start_system(lane, lane_dir, env, target, events)

        # The simulated user.
        scenario = Scenario.from_spec(spec, contacts_override=lane.contacts)
        driver = Driver(scenario, chain, f"http://127.0.0.1:{lane.ports['wallet_rpc']}", lane_dir / "observations.jsonl",
                        lane_dir.name, config.name, identity.public_ip, target, wallet_key=lane.key,
                        page_url=f"http://127.0.0.1:{lane.ports['web']}", chat_url=f"http://127.0.0.1:{lane.ports['chat_server']}",
                        emit=lambda kind, text, **data: events.emit("collect", kind, text, **data), chat_token=token,
                        quiet=recorder.wait_quiet, truth_path=lane_dir / "truth.jsonl")
        meta = read_meta(lane_dir)
        meta["t0"] = time.time()
        write_meta(lane_dir, meta)
        truths = driver.run_sessions()
        meta["t1"] = time.time()
        write_meta(lane_dir, meta)
        driver.wait_mined(truths, ChainReader(chain))
        write_jsonl(lane_dir / "truth.jsonl", truths)  # again, now with each payment's block
        stop_all(processes)
        processes = []
        observer.stop()
        observer = None
        events.emit("collect", "stopped", "chat sessions over; system and observers stopped")

        def waiting(window: float, left: float) -> None:
            events.emit("settle", "wait", f"waiting for the chain to fill the attacker's {window / 60:.0f}-minute window: "
                                          f"{left / 60:.1f} min left", seconds_left=left)

        settle_window(meta, bool(suite.get("settle", True)), waiting)
        meta["t_chain"] = time.time()
        write_meta(lane_dir, meta)
        _pull(lane_dir, chain, meta, events)
        analyse_lane(lane_dir, config, suite.get("knowledge", "whitebox"), events)
    finally:
        stop_all(processes)
        if observer is not None:
            observer.stop()
        if control is not None:
            control.close()


def _pull(lane_dir: Path, chain: Chain, meta: dict, events: Events) -> None:
    reader = ChainReader(chain)
    t0, t1 = float(meta["t0"]) - 120, min(float(meta["t1"]) + float(meta["window_s"]), time.time())
    first, last = reader.block_at(t0), reader.block_at(t1)
    events.emit("chain", "pull", f"reading the public chain, blocks {first} to {last}", first=first, last=last)
    txs = reader.window(t0, t1, tokens=[t.address for t in chain.tokens.values()])
    write_jsonl(lane_dir / "chain.jsonl", txs)
    senders = len({tx.sender for tx in txs})
    events.emit("chain", "pulled", f"{len(txs)} transactions from {senders} senders: the crowd the user hides in", txs=len(txs), senders=senders)


# ---- rescoring ----------------------------------------------------------------------------------------


def rescore_suite(suite_path: Path) -> list[str]:
    """New verdicts from every lane's saved claims, then the protection credit across lanes again."""
    from redteam.framework.suite import lane_never_ran
    from redteam.identity.analyse import lane_summary, rescore_lane

    lines = []
    for lane_dir in sorted((suite_path / "lanes").glob("*")):
        why = lane_never_ran(lane_dir)
        if why:
            lines.append(f"{lane_dir.name}: did not run ({why})")
        elif (lane_dir / "claims.jsonl").exists() and (lane_dir / "meta.json").exists():
            rescore_lane(lane_dir, get_config(read_meta(lane_dir).get("config", lane_dir.name)))
    credit_suite(suite_path, Events(suite_path / "events.jsonl"))
    for lane_dir in sorted((suite_path / "lanes").glob("*")):
        if (lane_dir / "meta.json").exists() and read_meta(lane_dir).get("verdicts"):
            lines.append(lane_summary(lane_dir))
    return lines


def config_names() -> list[str]:
    return list(load_matrix())
