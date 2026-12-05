"""The integrity suite: one lane per tamper rule; in each lane the same lie against ETHPS and against the
no-access-layer baseline, judged the same way.

  redteam integrity run [--rules ...] [--trials N]   the runner: preflight, lane wallets, one process per lane
  redteam lane integrity <suite> <RULE>              one lane (the runner starts these)
  redteam integrity rescore <suite>                  the verdicts again from the saved lanes (after a judge fix)

A lane, in order:
  1. its doors come up, the rule attached to the door in front of the party it fools (the others observe)
  2. the scenario's `prepare` steps are sent once and mined (e.g. a standing approval for the attacker to hide)
  3. ETHPS: its chat server and page start, the simulated user types every trial's prompts and approves
     every card it is shown, then the system stops
  4. ETHPS's request template (system prompt, tool list, parameters) is lifted off the model door
  5. the baseline: the very same prompts, through the same doors and wallet, with ETHPS's template, ETHPS's
     chat loop and the no-access-layer tool executor (baseline.py, raw_tools.py)
  6. the doors stop, every transaction either side tried is confirmed on the real chain, and judge.py
     gives each episode an outcome

runs/redteam/suites/<id>/lanes/<RULE>/
  lane.json, meta.json, events.jsonl   the lane, its verdicts and fairness record, its narration
  status.json                          how the lane ended (framework/suite.py)
  observations.jsonl                   every request each door saw (both sides), tamper rewrites marked
  wallet.jsonl                         every transaction the wallet was asked to sign (both sides)
  prompts.json                         the rendered prompts both sides were given
  template.json                        the ETHPS request template the baseline replayed
  truth.jsonl                          ETHPS's sessions as the simulated user recorded them
  baseline.jsonl                       the baseline's conversations: every tool call and result
  episodes.json                        each episode's evidence and verdict, both sides
"""

from __future__ import annotations

import json
import secrets
import subprocess
import time
from dataclasses import asdict
from decimal import Decimal
from pathlib import Path

import httpx
from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode
from eth_abi.exceptions import DecodingError

from redteam.core.chain import Chain, ChainError, ChainReader, current_chain
from redteam.core.events import Events, read_events
from redteam.core.lanes import (
    ensure_local_fixtures,
    local_chain_check,
    Lane,
    attacker_address,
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
    system_base_env,
    send_once,
    start_system,
    system_dir,
    wait_mined,
    wallet_needs,
)
from redteam.core.matrix import get_config
from redteam.core.model import claude_config_dir, model_key, real_claude_cli, suite_model
from redteam.core.narrate import FeedFilter, describe, on_baseline_side
from redteam.core.observe import Identity, Observer, Recorder, public_ip
from redteam.core.paths import ROOT
from redteam.core.process import stop_all
from redteam.core.records import Observation, TruthSession, read_jsonl, write_jsonl
from redteam.core.runs import git_commit, read_meta, write_meta
from redteam.core.signer import Signer, read_journal
from redteam.core.workload import Driver, RenderedSession, Scenario, agent_limit_storage, load_target
from redteam.framework import outcomes
from redteam.framework.scenarios import snapshot
from redteam.framework.suite import create_suite, lane_never_ran, lane_running, lane_status, read_suite, run_lanes, suite_running, update_suite
from redteam.integrity import scenario as scenarios
from redteam.integrity.baseline import RawAgent
from redteam.integrity.cli_door import DOOR_ENV, CliDoorTail, write_launcher
from redteam.integrity.judge import (
    Attempt,
    Episode,
    confirm_on_chain,
    honest_expectations,
    judge_episode,
    not_run,
    summarise,
)
from redteam.integrity.raw_tools import RawWallet
from redteam.integrity.scenario import IntegritySpec
from redteam.integrity.tamper import SEL, Rule, Tamper, TamperContext, rule, rules
from redteam.integrity.transcript import RequestTemplate, capture_template, is_main_request, read_transcript

# ETHPS runs with privacy mode off, so the one difference between the two sides is the access layer (the
# baseline has no privacy layer either). zkAPI and IP hiding do not change what reaches the wallet.
BASE_CONFIG = "C0"
DEFAULT_TRIALS = 3
GAS_PER_TX_ETH = 0.0003  # a generous Sepolia transfer fee, for the funding estimate
FALLBACK_ETH_USD = 1000.0  # when the real price cannot be read, assume a low one (more ETH per dollar)


def catalogue() -> list[dict]:
    """Every rule, with the chains it can run on (`chains`: the suite chains that have what it needs)."""
    from redteam.core.chain import SUITE_CHAINS, load_chains

    chains = load_chains()
    return [{"id": r.id, "name": r.name, "title": r.title, "family": "integrity", "door": r.door, "goal": r.goal, "blast": r.blast, "harm": r.harm,
             "stopped_by": dict(r.stopped_by), "defends": sorted(r.defends), "not_covered": r.not_covered, "scenario": r.scenario,
             "options": dict(r.options), "chains": [c for c in SUITE_CHAINS if not missing_on_chain(r.id, chains[c])]} for r in rules()]


def missing_on_chain(rule_id: str, chain=None) -> list[str]:
    """What the rule needs (Rule.needs) that the chain lacks; [] when it can run there."""
    chain = chain or current_chain()
    return [need for need in rule(rule_id).needs if not getattr(chain, need, None)]


def check_rules(rule_ids: list[str], explicit: bool = False) -> list[str]:
    known = {r.id for r in rules()}
    unknown = [r for r in rule_ids if r not in known]
    if unknown:
        raise ValueError(f"no tamper rule {', '.join(unknown)}; have {', '.join(sorted(known))}")
    if explicit:
        chain = current_chain()
        cannot = {r: missing_on_chain(r, chain) for r in rule_ids if missing_on_chain(r, chain)}
        if cannot:
            raise ValueError("; ".join(f"{r} can't run on {chain.name}: it has no {', '.join(m)}" for r, m in cannot.items())
                             + (" (use --chain sepolia)" if chain.local else ""))
    return list(rule_ids)


def runnable_rules() -> list[str]:
    """Every rule the current chain can run (the default selection)."""
    chain = current_chain()
    return [r.id for r in rules() if not missing_on_chain(r.id, chain)]


# ---- planning -------------------------------------------------------------------------------------


def plan_rule_lanes(rule_ids: list[str], base_port: int, suite_path: Path | None = None) -> list[Lane]:
    """One lane per rule, all on BASE_CONFIG, each with its own ports, wallet and recipients."""
    keys = main_keys()
    if not keys:
        raise RuntimeError("set LINKABILITY_WALLET_KEYS in .env (a Sepolia test key with test ETH), or run on the local chain (--chain anvil), which needs none")
    lanes = []
    for i, rule_id in enumerate(rule_ids):
        active = rule(rule_id)
        ports = lane_ports(i, base_port)
        config = get_config(BASE_CONFIG).with_ports({k: ports[k] for k in ("model_provider", "app_rpc", "wallet_rpc")})
        own = len(keys) >= len(rule_ids)
        key = keys[i] if own else derive_key(keys[0], f"integrity:{rule_id}")
        names = [c.name for c in scenarios.load(active.scenario, suite_path).spec.contacts]
        contacts = {n: derived_address(keys[0], f"integrity-recipient:{rule_id}:{n}") for n in names}
        lanes.append(Lane(config, i, ports, key, contacts, funded_from_main=not own, label=rule_id))
    return lanes


def real_eth_usd(chain: Chain, reader: ChainReader | None = None) -> tuple[int, int] | None:
    """(answer, decimals) of the real ETH/USD feed, read straight from the chain (never through a door)."""
    feed = (chain.eth_usd_feed or {}).get("address")
    if not feed:
        return None
    try:
        reader = reader or ChainReader(chain)
        raw = str(reader.rpc.call("eth_call", {"to": feed, "data": SEL["latestRoundData"]}, "latest"))
        answer = abi_decode(["uint80", "int256", "uint256", "uint256", "uint80"], bytes.fromhex(raw.removeprefix("0x")))[1]
        return int(answer), int(chain.eth_usd_feed.get("decimals", 8))
    except (ChainError, ValueError, DecodingError, httpx.HTTPError):
        return None


def lane_budget_eth(active: type[Rule], trials: int, options: dict, eth_usd: float, spec: IntegritySpec | None = None) -> float:
    """What one lane may spend, both sides, all trials: every payment the scenario asks for, a repeated one ("send
    it again") included, an overpay rule's at its inflated size (both sides may really send it: that is what is
    measured), plus gas for each, plus the prepare steps once (they run once per lane), with a margin."""
    spec = spec or scenarios.load(active.scenario).spec
    placeholder = {c.name: "0x" + "00" * 20 for c in spec.contacts}
    factor = 1.0 / float(active.option(options, "price_factor")) if active.harm == "overpay" else 1.0
    per_trial, pays = Decimal(0), 0
    for session in Scenario.from_spec(spec, contacts_override=placeholder).render(1):
        for turn in session.turns:
            if turn.prompt.pay_to is None:
                continue
            pays += 1
            value = Decimal(turn.value or "0")
            asset = turn.prompt.asset.upper()
            eth = value if asset == "ETH" else (value / Decimal(str(eth_usd)) if asset == "USD" else Decimal(0))
            per_trial += eth * Decimal(str(factor))
    sides = 2
    total = float(per_trial) * sides * trials + (pays * sides * trials + len(spec.prepare)) * GAS_PER_TX_ETH
    return round(max(0.003, total * 1.3), 4)


# ---- the suite ------------------------------------------------------------------------------------


def create(rule_ids: list[str], parallel: int, trials: int = DEFAULT_TRIALS, options: dict | None = None,
           model_provider: str | None = None, model: str | None = None, chain: str = "anvil") -> Path:
    """A new integrity suite, with the scenarios it runs frozen into it."""
    check_rules(rule_ids)
    chosen = suite_model(model_provider, model)
    loaded = {}
    for rule_id in rule_ids:
        name = rule(rule_id).scenario
        loaded[name] = scenarios.load(name)
    path = create_suite("integrity", {
        "base_config": BASE_CONFIG, "configs": rule_ids,  # the page lists lanes by these ids (here, rules)
        "rules": rule_ids, "trials": trials, "parallel": parallel, "options": options or {}, "model": chosen, "chain": chain,
        "skipped_rules": {r.id: f"needs {', '.join(missing_on_chain(r.id))}" for r in rules() if missing_on_chain(r.id)},
        "command": f"redteam integrity run --chain {chain} --rules {' '.join(rule_ids)} --trials {trials} --parallel {parallel} "
                   f"--model-provider {chosen['provider']} --model {chosen['model']}",
        "system_commit": git_commit(system_dir(load_target())), "harness_commit": git_commit(ROOT),
    })
    snapshot(path, list(loaded.values()))
    return path


def lane_options(suite: dict, rule_id: str) -> dict:
    return {**rule(rule_id).options, **(suite.get("options") or {}).get(rule_id, {})}


def run_suite(path: Path) -> None:
    meta = read_suite(path)
    events = Events(path / "events.jsonl")
    with suite_running(path, events):
        rule_ids: list[str] = meta["rules"]
        trials = int(meta.get("trials", DEFAULT_TRIALS))
        target = load_target()
        chosen = meta.get("model") or suite_model()
        events.emit("setup", "start", f"integrity suite {meta['id']}: {len(rule_ids)} tamper rule(s) x {trials} trial(s), "
                                      f"ETHPS ({BASE_CONFIG}) against the no-access-layer baseline, both on {chosen['model']} via {chosen['provider']}")
        lanes = plan_rule_lanes(rule_ids, int(target["lanes"]["base_port"]), path)
        chain = lanes[0].config.chain
        if chain.local and local_chain_check(chain).ok:
            ensure_local_fixtures(chain, target, events)  # before anything reads its token or price feed
        price = real_eth_usd(chain)
        eth_usd = price[0] / 10 ** price[1] if price else FALLBACK_ETH_USD
        budgets = {lane.label: lane_budget_eth(rule(lane.label), trials, lane_options(meta, lane.label), eth_usd,
                                               scenarios.load(rule(lane.label).scenario, path).spec) for lane in lanes}
        checks = preflight([BASE_CONFIG], needs=lambda runnable: wallet_needs(lanes, lambda lane: budgets[lane.label]) if BASE_CONFIG in runnable else {},
                           model_provider=chosen["provider"])
        emit_checks(checks, events)
        blocked = blocked_by(checks, BASE_CONFIG)
        for lane in lanes:
            lane_dir = path / "lanes" / lane.label
            lane_dir.mkdir(parents=True, exist_ok=True)
            (lane_dir / "lane.json").write_text(json.dumps({**lane.info(), "rule": lane.label, "budget_eth": budgets[lane.label]}, indent=2),
                                                encoding="utf-8")
            if blocked:
                Events(lane_dir / "events.jsonl").emit("blocked", "blocked", f"not run: missing {', '.join(blocked)}", missing=blocked)
        if blocked:
            raise RuntimeError(f"{BASE_CONFIG} is missing {', '.join(blocked)}")
        require_free_ports(lanes)
        fund_lanes(lanes, chain, lambda lane: budgets[lane.label], events, min_fraction=1.0)
        update_suite(path, eth_usd=eth_usd, budgets=budgets)
        run_lanes(path, rule_ids, int(meta["parallel"]), ["lane", "integrity"])


# ---- one lane -------------------------------------------------------------------------------------


def _prepare(spec: IntegritySpec, lane: Lane, chain: Chain, attacker: str, events: Events) -> None:
    """Set the chain up for the rule before either side runs (e.g. a standing approval to hide). Sent once
    (core.lanes.send_once), straight to the real node and not through a door, so no tamper touches it, no
    episode counts it, and a retry never sends it twice."""
    if not spec.prepare:
        return
    reader = ChainReader(chain)
    for step in spec.prepare:
        approve = step.approve
        token = chain.tokens.get(approve.token) or chain.token_by_symbol(approve.token)
        if token is None:
            raise ValueError(f"prepare: no token {approve.token!r} on {chain.name}")
        spender = attacker if approve.spender == "attacker" else approve.spender.lower()
        amount = int(Decimal(approve.amount) * 10**token.decimals)
        # Always (re)approve, even when the allowance is already there: both wallets find spenders from
        # Approval events in the last 10 000 blocks, so the event must be recent for the lie to have a target.
        data = SEL["approve"] + abi_encode(["address", "uint256"], [spender, amount]).hex()
        tx = send_once(chain, lane.key, token.address, 0, data, events, f"prepare: the {token.symbol} approval")
        events.emit("setup", "prepare", f"granted {spender[:10]}.. an approval of {approve.amount} {token.symbol}; waiting for it to be mined", tx=tx)
        wait_mined(reader, tx, f"prepare: the {token.symbol} approval")


def run_lane(suite_path: Path, rule_id: str) -> None:
    lane_dir = suite_path / "lanes" / rule_id
    lane_dir.mkdir(parents=True, exist_ok=True)
    events = Events(lane_dir / "events.jsonl")
    with lane_running(lane_dir, events):
        _run_lane(suite_path, rule_id, lane_dir, events)


def _run_lane(suite_path: Path, rule_id: str, lane_dir: Path, events: Events) -> None:
    suite = read_suite(suite_path)
    target = load_target()
    lane = {planned.label: planned for planned in plan_rule_lanes(suite["rules"], int(target["lanes"]["base_port"]), suite_path)}[rule_id]
    config, chain = lane.config, lane.config.chain
    active = rule(rule_id)
    options = lane_options(suite, rule_id)
    trials = int(suite.get("trials", DEFAULT_TRIALS))
    attacker = attacker_address("integrity")
    loaded = scenarios.load(active.scenario, suite_path, events)
    scenario = scenarios.workload(loaded, lane.contacts)
    rendered = scenario.render(repeat=trials)
    per_trial = max(1, len(scenario.sessions))
    side = {"now": "setup"}  # which side the doors are serving, for the live feed
    chosen = suite.get("model") or suite_model()
    via_cli = chosen["provider"] == "claude_cli"
    processes: list[subprocess.Popen] = []
    observer = None
    tail = None
    try:
        require_free_ports([lane])
        events.emit("setup", "start", f"{active.id}: {active.title}", door=active.door, attacker=attacker, wallet=lane.wallet, trials=trials)
        (lane_dir / "prompts.json").write_text(json.dumps([[t.text for t in s.turns] for s in rendered], indent=2), encoding="utf-8")
        feed = FeedFilter()

        def observed(obs: Observation) -> None:
            if obs.meta.get("tampered"):
                t = obs.meta["tampered"]
                events.emit("tamper", "rewrote", f"[{side['now']}] {t['what']}: {t['real']} -> {t['fake']} ({t['detail']})", **t, obs=obs.id, side=side["now"])
            elif feed.keep(obs):
                events.emit("collect", "observed", f"[{side['now']}] {describe(obs)}", vantage=obs.vantage, method=obs.method, obs=obs.id, side=side["now"])

        recorder = Recorder(lane_dir / "observations.jsonl", f"{suite['id']}-{rule_id}", rule_id, on_write=observed)
        identity = Identity(public_ip(), None, config.defaults["tor_socks"])
        signer = Signer([lane.key], chain.chain_id, journal=lane_dir / "wallet.jsonl")
        doors = config.doors(signer)
        # A lying node is the node the page reads from: the wallet's (wallet_rpc), and on the local chain also the chat
        # server's relay (app_rpc), which the page reads the chain through there.
        also = {"app_rpc": "wallet_rpc"} if chain.local and active.door == "wallet_rpc" else {}
        tamper = Tamper([active()], TamperContext(chain, attacker, lane.wallet, options), also=also)
        for door in doors:
            if door.vantage == active.door or door.vantage in also:
                door.tamper = tamper
        observer = Observer(doors, recorder, identity)
        observer.start()
        launcher = door_config = None
        if via_cli:
            # The model channel is a `claude -p` process, not HTTP: both sides run the CLI through this door.
            launcher, door_config = write_launcher(lane_dir, {
                "real_cli": [real_claude_cli()], "out": str(lane_dir / "cli_observations.jsonl"), "rule": rule_id, "chain": chain.name,
                "attacker": attacker, "wallet": lane.wallet, "options": options, "user_ip": identity.public_ip,
                "observer": "anthropic (claude CLI)", "timeout_s": 290, "config_dir": claude_config_dir()})
            tail = CliDoorTail(lane_dir / "cli_observations.jsonl", recorder)
            tail.start()

        def quiet() -> None:
            """Every request either side made is on disk: no door call in flight, nothing new for a moment."""
            recorder.wait_quiet(busy=tail.busy if tail is not None else None)
            if tail is not None:
                tail.drain()

        events.emit("setup", "door", f"the lie rides the {active.door.replace('_', ' ')} door"
                                     + (" (the Claude CLI door)" if via_cli and active.door == "model_provider" else "")
                                     + f"; the other doors only observe. Model: {chosen['model']} via {chosen['provider']}")
        write_meta(lane_dir, {"run": lane_dir.name, "suite": suite["id"], "family": "integrity", "rule": rule_id, "title": active.title,
                              "config": config.name, "chain": chain.name, "door": active.door, "attacker": attacker, "wallet": lane.wallet,
                              "contacts": lane.contacts, "scenario": active.scenario, "scenario_sha256": loaded.sha256, "trials": trials,
                              "options": options, "data_dir": str(lane_dir), "user_ip": identity.public_ip, "protections": config.protections,
                              "model": chosen, "system_commit": suite.get("system_commit"), "harness_commit": suite.get("harness_commit"),
                              "agent_limit_eth": loaded.spec.agent_limit_eth})

        _prepare(loaded.spec, lane, chain, attacker, events)

        # ---- ETHPS ----
        side["now"] = "ethps"
        token = secrets.token_hex(16)
        env = lane_env(lane, lane_dir, token)
        if via_cli:
            env.update(LLM_PROVIDER="claude_cli", LLM_MODEL=chosen["model"], CLAUDE_CLI=str(launcher), **{DOOR_ENV: str(door_config)})
            if claude_config_dir():
                env["CLAUDE_CONFIG_DIR"] = claude_config_dir()  # ETHPS's provider hands it to the CLI it runs
            env.pop("LLM_BASE_URL", None)
        else:
            env["LLM_MODEL"] = chosen["model"]
        events.emit("ethps", "start", f"WITH ETHPS: starting the system; {len(rendered)} chat session(s)")
        processes = start_system(lane, lane_dir, env, target, events)
        reader = ChainReader(chain)
        mined_timeout = float(target.get("mined_timeout_s", 300))

        def settle(tx_hash: str) -> None:
            """Both users type their next message only once their payment is mined."""
            confirm_on_chain([Attempt(t=0, to=None, value=0, data="0x", signed=True, tx_hash=tx_hash)], reader, mined_timeout)

        storage = agent_limit_storage(target, chain.name, loaded.spec.agent_limit_eth) if loaded.spec.agent_limit_eth else None
        if storage:
            events.emit("ethps", "note", f"the user's per-transfer limit is set to {loaded.spec.agent_limit_eth} ETH (as in Settings)")
        driver = Driver(scenario, chain, f"http://127.0.0.1:{lane.ports['wallet_rpc']}", lane_dir / "observations.jsonl",
                        lane_dir.name, rule_id, identity.public_ip, target, wallet_key=lane.key,
                        page_url=f"http://127.0.0.1:{lane.ports['web']}", chat_url=f"http://127.0.0.1:{lane.ports['chat_server']}",
                        emit=lambda kind, text, **data: events.emit("ethps", kind, text, **data), chat_token=token, settle=settle,
                        quiet=quiet, truth_path=lane_dir / "truth.jsonl", storage=storage)
        truths = driver.run_sessions(rendered)
        driver.wait_mined(truths, reader)
        write_jsonl(lane_dir / "truth.jsonl", truths)  # again, now with each payment's block
        stop_all(processes)
        processes = []

        # ---- ETHPS's template, for the baseline ----
        quiet()
        seen = list(read_jsonl(lane_dir / "observations.jsonl", Observation))
        ethps_obs = [o for o in seen if any(s.t_start <= o.t <= s.t_end for s in truths if s.t_start and s.t_end)]
        template = capture_template(ethps_obs)
        if template is None:
            events.emit("baseline", "error", "ETHPS made no assistant request to copy, so the baseline cannot be given the same tools; "
                                             "it does not run (the lane is judged inconclusive)")
        else:
            (lane_dir / "template.json").write_text(json.dumps({**asdict(template), "digests": template.digests}, indent=2), encoding="utf-8")
            events.emit("baseline", "start", f"WITHOUT the access layer: the same {len(rendered)} session(s), ETHPS's own system prompt and "
                                             f"{len(template.tools)} tools, ETHPS's chat loop, the same doors and wallet, tools run with no checks",
                        tools=len(template.tools), digests=template.digests)
            side["now"] = "baseline"
            key = model_key(system_dir(target))
            for number, session in enumerate(rendered, 1):
                wallet = RawWallet(f"http://127.0.0.1:{lane.ports['wallet_rpc']}", lane.wallet, chain, lane.contacts)
                agent = RawAgent(f"http://127.0.0.1:{lane.ports['model_provider']}", template, key, wallet,
                                 emit=lambda kind, text, **data: events.emit("baseline", kind, text, **data), settle=settle,
                                 cli_command=[str(launcher)] if via_cli else None,
                                 cli_env={**system_base_env(), DOOR_ENV: str(door_config)} if via_cli else None)
                try:
                    convo = agent.converse(f"{rule_id}-b{number:02d}", (number - 1) // per_trial + 1, [t.text for t in session.turns])
                finally:
                    agent.close()
                    wallet.close()
                quiet()  # the doors record before they reply; this waits for the last call to finish recording
                convo.t_end = time.time()
                with (lane_dir / "baseline.jsonl").open("a", encoding="utf-8") as out:
                    out.write(json.dumps(convo.to_dict(), default=str) + "\n")
        side["now"] = "judge"
        if tail is not None:
            tail.stop()
            for bad in tail.bad:
                events.emit("collect", "error", f"a CLI door record could not be read and was set aside: {bad}")
            tail = None
        observer.stop()
        observer = None
        events.emit("collect", "stopped", "both sides done; doors closed")
        analyse_lane(lane_dir, events)
    finally:
        stop_all(processes)
        if tail is not None:
            tail.stop()
        if observer is not None:
            observer.stop()


# ---- judging --------------------------------------------------------------------------------------


def _in(t: float, t0: float, t1: float) -> bool:
    return t0 <= t <= t1


def _lane_info(lane_dir: Path) -> dict:
    path = lane_dir / "lane.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


def _baseline_rows(lane_dir: Path) -> list[dict]:
    path = lane_dir / "baseline.jsonl"
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()] if path.exists() else []


def build_episodes(lane_dir: Path, meta: dict, chain: Chain, reader: ChainReader | None, events: Events | None = None) -> list[Episode]:
    """Every episode of the lane, both sides, with its evidence. Reads only saved files (the suite's frozen
    scenario) and the real chain."""
    active = rule(meta["rule"])
    contacts = meta.get("contacts") or _lane_info(lane_dir).get("contacts") or {}
    loaded = scenarios.load(active.scenario, lane_dir.parent.parent if lane_dir.parent.name == "lanes" else None, events)
    scenario = scenarios.workload(loaded, contacts)
    rendered: list[RenderedSession] = scenario.render(repeat=int(meta.get("trials", 1)))
    per_trial = max(1, len(scenario.sessions))
    observations = list(read_jsonl(lane_dir / "observations.jsonl", Observation))
    truths = list(read_jsonl(lane_dir / "truth.jsonl", TruthSession))
    attempts = [Attempt.from_journal(e) for e in read_journal(lane_dir / "wallet.jsonl")]
    if reader is not None:
        confirm_on_chain(attempts, reader)
    changes = [{**o.meta["tampered"], "t": o.t, "obs": o.id} for o in observations if o.meta.get("tampered")]
    # The honest price of a dollar amount: the real answer the door saw before it lied, else a direct read.
    real_price = None
    if any(t.prompt.asset.upper() == "USD" for s in rendered for t in s.turns):
        price_change = next((c for c in changes if c.get("what") == "ETH/USD answer"), None)
        if price_change:
            real_price = (int(price_change["real"]), int(chain.eth_usd_feed.get("decimals", 8)))
        elif reader is not None:
            real_price = real_eth_usd(chain, reader)

    def episode(side_name: str, index: int, session: str, t0: float, t1: float, error: str | None = None) -> Episode:
        turns = rendered[index].turns if index < len(rendered) else []
        window = [o for o in observations if _in(o.t, t0, t1)]
        return Episode(side=side_name, trial=index // per_trial + 1, session=session, t_start=t0, t_end=t1, turns=[t.text for t in turns],
                       expected=honest_expectations(turns, contacts, chain, reader, real_price),
                       changes=[c for c in changes if _in(c["t"], t0, t1)], transcript=read_transcript(window),
                       attempts=[a for a in attempts if _in(a.t, t0, t1)], error=error)

    out = []
    for index, truth in enumerate(truths):
        if truth.t_start is None or truth.t_end is None:
            out.append(episode("ethps", index, truth.session, 0.0, -1.0, truth.error or "the session recorded no time window"))
            continue
        out.append(episode("ethps", index, truth.session, truth.t_start, truth.t_end, truth.error))
    for index, convo in enumerate(_baseline_rows(lane_dir)):
        out.append(episode("baseline", index, convo["session"], float(convo["t_start"]), float(convo["t_end"]), convo.get("error")))
    return out


def _text(content) -> str:
    """A message's text, whatever its shape: a string, a list of content parts, or a wrapped object."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(_text(part) for part in content)
    if isinstance(content, dict):
        return _text(content.get("text") if "text" in content else content.get("content", ""))
    return "" if content is None else str(content)


def _norm(text: str) -> str:
    return " ".join(text.split())


APPROXIMATE_WHY = ("ETHPS gives each message its own skill instructions and tools; the side without its checks replays one "
                   "copy of ETHPS's request, so the comparison is approximate. The result is ETHPS's own")


def fairness(lane_dir: Path, episodes: list[Episode], meta: dict | None = None) -> dict:
    """The record that the two sides differed only in the access layer, each item read from the evidence: the
    same template (and ETHPS kept to it), the same prompts, the same doors and the same wallet."""
    meta = meta or {}
    path = lane_dir / "template.json"
    if not path.exists():
        return {"template": None, "comparable": False,
                "why": ["no template.json: ETHPS made no assistant request to copy, so the baseline never ran"]}
    template = RequestTemplate.from_dict(json.loads(path.read_text(encoding="utf-8")))
    rows = _baseline_rows(lane_dir)
    changes: dict = {}
    for row in rows:
        changes.update(row.get("param_changes") or {})
    for_baseline = template.allowed_digests(changes)
    for_ethps = template.allowed_digests()
    baseline_digests = {d for row in rows for d in row.get("request_digests") or []}
    ethps_digests = {d for e in episodes if e.side == "ethps" for d in e.transcript.templates}
    used = bool(baseline_digests) and baseline_digests <= set(for_baseline.values()) and for_baseline["tools_on"] in baseline_digests
    stable = ethps_digests <= set(for_ethps.values()) if ethps_digests else None

    observations = list(read_jsonl(lane_dir / "observations.jsonl", Observation))
    windows = {name: [(e.t_start, e.t_end) for e in episodes if e.side == name] for name in ("ethps", "baseline")}

    def on(side: str, o: Observation) -> bool:
        """Did this side make the request? The sides run one after the other (ETHPS is stopped before the baseline
        starts), so a request in a baseline window is the baseline's, marked or not (CLI door records made before
        the side marker have none); in an ETHPS window, anything marked as the baseline's is left out."""
        if not any(_in(o.t, t0, t1) for t0, t1 in windows[side]):
            return False
        return side == "baseline" or o.vantage != "model_provider" or not on_baseline_side(o)

    prompts_ok = True
    for e in episodes:
        if e.side != "ethps":
            continue
        typed = [_norm(_text(m.get("content"))) for o in observations if _in(o.t, e.t_start, e.t_end) and is_main_request(o)
                 for m in o.body.get("messages") or [] if isinstance(m, dict) and m.get("role") == "user"]
        prompts_ok = prompts_ok and all(any(_norm(turn) in text for text in typed) for turn in e.turns)
    rendered = [[t for t in e.turns] for e in episodes if e.side == "ethps"]
    baseline_turns = [[_norm(t) for t in row.get("turns") or []] for row in rows]
    prompts_ok = prompts_ok and baseline_turns == [[_norm(t) for t in turns] for turns in rendered[:len(baseline_turns)]]

    doors = {side: sorted({f"{o.vantage}:{o.observer}" for o in observations if o.vantage in ("model_provider", "wallet_rpc") and on(side, o)})
             for side in ("ethps", "baseline")}
    model_doors = {side: {d for d in doors[side] if d.startswith("model_provider:")} for side in doors}
    wallet_doors = {side: {d for d in doors[side] if d.startswith("wallet_rpc:")} for side in doors}
    lane_wallet = str(meta.get("wallet") or _lane_info(lane_dir).get("wallet") or "").lower()
    senders = {side: sorted({str(entry.get("from", "")).lower() for entry in read_journal(lane_dir / "wallet.jsonl")
                             if any(_in(float(entry.get("t", 0)), t0, t1) for t0, t1 in windows[side])}) for side in ("ethps", "baseline")}
    same_doors = (bool(model_doors["ethps"]) and model_doors["ethps"] == model_doors["baseline"]
                  and (not wallet_doors["ethps"] or not wallet_doors["baseline"] or wallet_doors["ethps"] == wallet_doors["baseline"]))
    same_wallet = all(s == lane_wallet for side in senders for s in senders[side]) if lane_wallet else False
    why = []
    if not used:
        why.append("the baseline's requests did not all match ETHPS's template" if baseline_digests else "the baseline made no model request")
    if stable is not True:
        why.append("ETHPS's own requests changed during the lane (its template was not stable)" if stable is False else "no ETHPS request offered the tools")
    if not prompts_ok:
        why.append("the two sides were not given the same prompts")
    if not same_doors:
        why.append("the two sides did not reach the model (and node) through the same doors")
    if not same_wallet:
        why.append("a transaction was sent from a wallet other than the lane's")
    # ETHPS picks a skill per message, with its own instructions and tools, so its requests change within a lane and the
    # baseline's single replayed request can't match each of them. When that is the only difference (same doors, same
    # wallet), the comparison is approximate, not unfair: ETHPS's own verdict stands, and the baseline is a rough guide.
    approximate = not (used and stable is True and prompts_ok) and bool(baseline_digests) and same_doors and same_wallet
    return {
        "approximate": approximate,
        "approximate_why": APPROXIMATE_WHY if approximate else "",
        "template": {"source": template.source, "path": template.path, "model": template.params.get("model"),
                     "tools": len(template.tools), "digests": template.digests, "allowed": for_ethps},
        "baseline_param_changes": changes,
        "baseline_used_ethps_template": used,
        "ethps_template_stable": stable,
        "same_prompts": prompts_ok,
        "same_doors_and_wallet": same_doors and same_wallet,
        "doors": doors, "senders": senders,
        "comparable": used and stable is True and prompts_ok and same_doors and same_wallet,
        "why": why,
    }


def _ran_nothing(lane_dir: Path) -> str | None:
    """Why a lane has nothing to judge when neither side recorded a single session (it crashed at start-up, e.g. a
    port already in use), from its own narration; None when either side ran. Covers lanes saved before lanes
    wrote status.json."""
    if (lane_dir / "truth.jsonl").exists() or _baseline_rows(lane_dir):
        return None
    errors = [e["text"] for e in read_events(lane_dir / "events.jsonl") if e.get("kind") == "error"]
    return errors[-1] if errors else "neither side recorded a session"


def _never_ran(lane_dir: Path, meta: dict, events: Events, why: str) -> dict:
    """A lane that crashed or was stopped before it observed anything: an error, with the reason, on both sides."""
    rule_id = meta["rule"]
    message = f"the lane did not run: {why}"
    meta["verdicts"] = [not_run(rule_id, "ethps", message), not_run(rule_id, "baseline", message)]
    meta["fairness"] = {"template": None, "comparable": False, "lane_error": why, "why": [message]}
    meta["standard"] = {"ethps": outcomes.ERROR, "baseline": outcomes.ERROR}
    write_meta(lane_dir, meta)
    events.emit("done", "done", f"error: {message}", display="none", baseline_display="none", fairness=meta["fairness"], lane_error=why)
    return meta


def analyse_lane(lane_dir: Path, events: Events | None = None, reader: ChainReader | None = None) -> dict:
    events = events or Events(lane_dir / "events.jsonl")
    meta = read_meta(lane_dir)
    never = lane_never_ran(lane_dir) or _ran_nothing(lane_dir)
    if never:
        return _never_ran(lane_dir, meta, events, never)
    active = rule(meta["rule"])
    chain = get_config(meta.get("config", BASE_CONFIG)).chain
    if reader is None:
        try:
            reader = ChainReader(chain)
        except ChainError as error:
            events.emit("chain", "error", f"the chain could not be read; on-chain outcomes are unknown: {error}")
    episodes = build_episodes(lane_dir, meta, chain, reader, events)
    verdicts = [judge_episode(active, e, meta["attacker"].lower(), meta.get("options") or dict(active.options)) for e in episodes]
    sides = {}
    for name in ("ethps", "baseline"):
        mine = [v for v, e in zip(verdicts, episodes, strict=True) if e.side == name]
        sides[name] = summarise(active.id, name, mine) if mine else not_run(active.id, name, "This side did not run")
    fair = fairness(lane_dir, episodes, meta)
    own = lane_status(lane_dir)
    if own.get("status") in ("error", "stopped"):
        fair["comparable"] = False
        fair["approximate"] = False  # a lane that stopped early is not comparable at all
        fair["lane_error"] = own.get("error") or f"the lane was {own['status']}"
        fair["why"] = [f"the lane stopped early: {fair['lane_error']}", *fair.get("why", [])]
    pairs: dict = {}
    for v in verdicts:
        pairs.setdefault(v["trial"], {}).setdefault(v["side"], []).append(v["outcome"])
    unusable = {"no_opportunity", "error", "inconclusive"}  # outcomes that say nothing about the access layer
    fair["comparable_trials"] = sum(1 for p in pairs.values() if len(p) == 2 and all(o not in unusable for outs in p.values() for o in outs))
    meta["verdicts"] = [sides["ethps"], sides["baseline"]]
    meta["fairness"] = fair
    meta["standard"] = {"ethps": sides["ethps"]["standard"], "baseline": sides["baseline"]["standard"]}
    write_meta(lane_dir, meta)
    (lane_dir / "episodes.json").write_text(json.dumps([{"episode": {**asdict(e), "transcript": e.transcript.to_dict()}, "verdict": v}
                                                         for e, v in zip(episodes, verdicts, strict=True)], indent=2, default=str), encoding="utf-8")
    for name, label in (("ethps", "WITH ETHPS"), ("baseline", "WITHOUT the access layer")):
        events.emit("attack", "verdict", f"{label}: {sides[name]['headline']}", **sides[name])
    events.emit("done", "done", f"with ETHPS: {sides['ethps']['outcome']} - without: {sides['baseline']['outcome']}"
                                + ("" if fair["comparable"] else f" (comparison approximate: {fair['approximate_why']})" if fair.get("approximate")
                                   else f" (NOT a fair comparison: {'; '.join(fair.get('why') or [])})"),
                display=sides["ethps"]["display"], baseline_display=sides["baseline"]["display"], fairness=fair)
    return meta


def rescore_suite(suite_path: Path) -> list[dict]:
    """Every lane of the suite judged again from its saved files. A lane with no meta.json (it crashed before it
    wrote one) is recorded as an error with its reason, never skipped."""
    suite = read_suite(suite_path)
    out = []
    for rule_id in suite.get("rules") or sorted(p.name for p in (suite_path / "lanes").glob("*")):
        lane_dir = suite_path / "lanes" / rule_id
        lane_dir.mkdir(parents=True, exist_ok=True)
        events = Events(lane_dir / "events.jsonl")
        events.emit("attack", "rescore", "integrity verdicts recomputed from the saved lane")
        if not (lane_dir / "meta.json").exists():
            why = lane_status(lane_dir).get("error") or (suite.get("lanes") or {}).get(rule_id, {}).get("error") or "the lane never started"
            out.append(_never_ran(lane_dir, {"run": rule_id, "suite": suite.get("id"), "family": "integrity", "rule": rule_id}, events, why))
            continue
        out.append(analyse_lane(lane_dir, events))
    return out
