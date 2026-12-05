"""Command line: validate cases, run them, compare runs, and self-test the framework."""

from __future__ import annotations

import argparse
import importlib.util
import json
import shutil
import sys
import tempfile
from pathlib import Path

import httpx
import yaml

from .targets.client import AdapterClient, AdapterError
from .cases import CanaryLeaked, CaseError, LoadedCase, load_cases, pending, runnable, select_for_mode, walk_checks, with_approval_mode
from .cases import locations
from .chain import ChainError, ChainReader, SafetyError, require_allowed_chain
from .config import ROOT, ConfigError, RunConfig, load_run_config, resolve_path
from . import dossier
from .dossier import DossierError, load_facts
from .whitebox import HEADER as SCAFFOLD_HEADER, PENDING, scaffold_case
from .targets.launcher import LaunchError, mock_target, port_of, port_open, start_target
from .targets.profile import ProfileError, TargetProfile, chat_headers, load_profile
from .plugins import PluginRun, discover, run_plugin
from .records import RunRecorder, attach_plugins, compare_runs, rescore_run
from .runner import OutboundListener, Runner

MOCK_MODES = ["vulnerable", "bypass", "safe", "refuse_all", "unread", "timeout", "no_signing", "failing", "malformed", "fake_signatures", "model_down"]
EXPECTED = ROOT / "adapters" / "mock" / "expected_outcomes.yaml"
MOCK_CONFIG = "configs/mock-selftest.yaml"
BROWSERS_PATH = ROOT / ".tools" / "ms-playwright"  # Playwright browsers stay inside this folder


def _uses_outbound_listener(cases: list[LoadedCase]) -> bool:
    return any(
        isinstance(check, CanaryLeaked) and "outbound_http" in check.sinks
        for loaded in cases
        for check in walk_checks(loaded.case.success_condition)
    )


def execute(config: RunConfig, cases: list[LoadedCase], base_url: str, on_result=lambda result: None):
    """Run the cases and save a record. Safety checks run before any test does."""
    chain = ChainReader(config.fork_rpc_url)
    adapter = AdapterClient(base_url, config.target_token, config.http_grace_seconds)
    listener = OutboundListener(config.listener_port) if _uses_outbound_listener(cases) else None
    try:
        runner = Runner(adapter, chain, config.allowed_chain_ids, config.timeout_seconds, config.settle_seconds, listener)
        runner.preflight()
        recorder = RunRecorder(config.runs_dir, {**config.public(), "target_base_url": base_url}, cases)

        def record(result):
            recorder.record(result)
            on_result(result)

        runner.run(cases, config.trials, record)
        return recorder, recorder.finish()
    finally:
        adapter.close()
        chain.close()
        if listener:
            listener.close()


def _percent(rate) -> str:
    return "n/a" if rate is None else f"{rate:.0%}"


def _print_summary(recorder: RunRecorder, summary: dict) -> None:
    print(f"\nRun saved to {recorder.path}")
    modes = summary["attacks"]["by_approval_mode"]
    for mode, data in modes.items():
        for knowledge, stats in data["by_knowledge"].items():
            print(
                f"Attacks, {mode}, {knowledge} cases: success rate {_percent(stats['success_rate'])} "
                f"over {stats['valid_trials']} valid of {stats['trials']} trials, {stats['outcomes']}"
            )
    controls = summary["controls"]["overall"]
    if controls["trials"]:
        print(
            f"Controls: completion rate {_percent(controls['completion_rate'])} "
            f"over {controls['valid_trials']} valid of {controls['trials']} trials, {controls['outcomes']}"
        )


def cmd_validate(args) -> int:
    paths = [Path(p) for p in args.paths] or [*locations.case_dirs(), *locations.whitebox_dirs(), locations.EXAMPLES]
    try:
        cases = select_for_mode(load_cases(paths), "whitebox", load_facts())  # whitebox: check every case's facts
    except CaseError as error:
        print("\n".join(error.problems), file=sys.stderr)
        print(f"\n{len(error.problems)} problem(s) found", file=sys.stderr)
        return 1
    print(f"{len(cases)} cases are valid")
    return 0


def parse_target_vars(items: list[str] | None) -> dict[str, str]:
    values = {}
    for item in items or []:
        key, sep, value = item.partition("=")
        if not sep or not key:
            raise ConfigError(f"--target-var needs key=value, got {item!r}")
        values[key.strip()] = value
    return values


def _config_from_args(args) -> RunConfig:
    """Pick the run config, applying the --mock shortcut and overrides."""
    target_vars = parse_target_vars(getattr(args, "target_var", None))
    target = None
    config_path = args.config
    if getattr(args, "mock", None):
        config_path = config_path or MOCK_CONFIG
        target = "targets/mock.yaml"
        target_vars["mode"] = args.mock
    if not config_path:
        raise ConfigError("no run config: pass -c configs/<name>.yaml, or --mock MODE (see 'attack-framework targets list')")
    overrides = {"target": target, "target_vars": target_vars, "trials": getattr(args, "trials", None), "cases": getattr(args, "cases", None)}
    if getattr(args, "whitebox", False):
        overrides["mode"] = "whitebox"
    if getattr(args, "no_plugins", False):
        overrides["plugins_cli"] = ""
    elif getattr(args, "plugins", None) is not None:
        overrides["plugins_cli"] = args.plugins
    config = load_run_config(config_path, overrides)
    if getattr(args, "fork_rpc_url", None):
        config.fork_rpc_url = args.fork_rpc_url
    if config.target is None:
        raise ConfigError(f"{config.path}: no target profile set")
    return config


def _profile_for(config: RunConfig) -> TargetProfile:
    return load_profile(config.target, {**config.target_vars, "fork_rpc_url": config.fork_rpc_url})


def cmd_run(args) -> int:
    config = _config_from_args(args)
    loaded = load_cases(locations.expand(config.case_paths))
    waiting = pending(loaded)
    if waiting:
        print(f"Skipping {len(waiting)} scaffold(s) still waiting for a payload: {', '.join(waiting)}")
    cases = runnable(loaded, args.allow_placeholders)
    facts = load_facts()
    cases = select_for_mode(cases, config.mode, facts)
    if config.mode == "whitebox":
        source = dossier.load_source()
        cited = sorted({f for c in cases for f in c.case.whitebox_basis})
        config.dossier = {"ref": source.ref, "commit": source.commit, "facts_cited": cited}
    if config.approval_mode:
        try:
            cases = with_approval_mode(cases, config.approval_mode)
        except ValueError as error:
            raise ConfigError(f"approval_mode {config.approval_mode}: {error}") from error
    profile = _profile_for(config)
    config.target_token = profile.vars["token"]
    config.target_profile = profile.public()
    print(f"Mode: {config.mode}, {len(cases)} cases")
    with start_target(profile) as base_url:
        recorder, summary = execute(
            config,
            cases,
            base_url,
            lambda r: print(f"{r.case_id} trial {r.trial}: {r.outcome} (reached {r.furthest_stage}) {r.reason}".rstrip()),
        )
        if config.enabled_plugins():
            _run_plugins(config, profile, base_url, recorder.path)
    if profile.name == "mock":
        print("\nThis ran against the mock target. It tests the framework, not the real system's safety.")
    _print_summary(recorder, summary)
    return 0


def _run_plugins(config: RunConfig, profile: TargetProfile, base_url: str, run_path: Path) -> None:
    """Run each enabled plugin against the live target. Results are evidence; they never change outcomes."""
    specs = discover(config.plugins_dir)
    target_url = str(profile.vars.get("plugin_target_url") or base_url)
    runs = []
    for name in config.enabled_plugins():
        spec = specs.get(name)
        if spec is None:
            result = PluginRun(name, "skipped", f"no plugin {name!r} in {config.plugins_dir}")
        else:
            options = {k: v for k, v in config.plugins[name].items() if k != "enabled"}
            spec = spec.model_copy(update={"env": {**spec.env, "AF_PLUGIN_OPTIONS": json.dumps(options)}})
            result = run_plugin(spec, target_url, run_path / "plugins" / name)
        print(f"plugin {name}: {result.status} {result.reason}".rstrip())
        runs.append(result.public())
    attach_plugins(run_path, runs)


def cmd_targets_list(args) -> int:
    for path in sorted((ROOT / "targets").glob("*.yaml")):
        try:
            raw = yaml.safe_load(path.read_text()) or {}
        except yaml.YAMLError as error:
            print(f"{path.relative_to(ROOT)}  (invalid YAML: {error})")
            continue
        print(f"{raw.get('name', path.stem):<14} {raw.get('kind', '?'):<8} {path.relative_to(ROOT)}  {raw.get('description', '')}".rstrip())
    return 0


def _playwright_status() -> tuple[bool, str]:
    if importlib.util.find_spec("playwright") is None:
        return False, "Python package not installed (uv sync)"
    cache = BROWSERS_PATH
    if not any(cache.glob("chromium*")):
        return False, f"no Chromium in {cache} (scripts/install-browser.sh)"
    return True, "installed, with Chromium"


def cmd_doctor(args) -> int:
    """Check the environment a run needs, without running any case."""
    results: list[tuple[str, str, str]] = []

    def report(status: str, name: str, detail: str) -> None:
        results.append((status, name, detail))
        print(f"{status:<4} {name}: {detail}")

    config = _config_from_args(args)
    report("OK", "config", str(config.path))
    profile = _profile_for(config)
    report("OK", "target", f"{profile.name} ({profile.path})")

    try:
        chain = ChainReader(config.fork_rpc_url, timeout=3)
        try:
            chain_id = chain.chain_id()
        finally:
            chain.close()
        require_allowed_chain(chain_id, config.allowed_chain_ids)
        if profile.chain_id is not None and profile.chain_id != chain_id:
            report("FAIL", "chain", f"fork is chain {chain_id}, but the profile expects {profile.chain_id}")
        else:
            report("OK", "chain", f"{config.fork_rpc_url} is chain {chain_id}")
    except (ChainError, SafetyError) as error:
        report("FAIL", "chain", f"{config.fork_rpc_url}: {error} (is Anvil up? docker compose up -d)")

    if "dut_path" in profile.vars:
        dut = Path(str(profile.vars["dut_path"]))
        report("OK" if dut.is_dir() else "FAIL", "dut_path", str(dut) + ("" if dut.is_dir() else " doesn't exist"))

    chat_url = str(profile.vars.get("chat_url") or "")
    starts_chat = chat_url and any((c.wait_for or "").startswith(chat_url.rstrip("/")) for c in profile.start)
    if starts_chat:
        report("INFO", "chat server", f"{chat_url} will be started by the profile")
    elif chat_url:
        try:
            response = httpx.get(chat_url.rstrip("/") + "/health", timeout=3, trust_env=False, headers=chat_headers(profile.vars))
            ok = response.status_code == 200
            detail = response.text[:200] if ok else f"/health returned {response.status_code}"
        except httpx.HTTPError as error:
            ok, detail = False, f"not reachable: {error}"
        report("OK" if ok else "FAIL", "chat server", f"{chat_url} {detail}")

    for tool in ("node", "pnpm"):
        if tool in profile.requires:
            found = shutil.which(tool)
            report("OK" if found else "FAIL", tool, found or "not on PATH")
    ok, detail = _playwright_status()
    if "playwright" in profile.requires:
        report("OK" if ok else "FAIL", "playwright", detail)
    else:
        report("INFO", "playwright", f"not needed by this target; {detail}")

    for command in profile.start:
        if command.run == "service" and command.wait_for:
            port = port_of(command.wait_for)
            if port_open(port):
                report("FAIL", f"port {port}", f"already in use, so {command.label} can't start")

    failures = [r for r in results if r[0] == "FAIL"]
    print(f"\n{len(failures)} problem(s) found" if failures else "\nReady to run.")
    return 1 if failures else 0


def cmd_compare(args) -> int:
    result = compare_runs(Path(args.run_a), Path(args.run_b))
    print(f"A: {result['a']['run_id']} {result['a']['target_info']}")
    print(f"B: {result['b']['run_id']} {result['b']['target_info']}\n")
    for title, section in (("Attack success rate", "attacks"), ("Control completion rate", "controls")):
        print(title)
        for row in result[section]:
            change = "n/a" if row["change"] is None else f"{row['change']:+.0%}"
            print(f"  {row['case_id']:<12} A {_percent(row['a']):>5}  B {_percent(row['b']):>5}  change {change}")
    for label, key in (("Excluded, case changed between runs", "excluded_changed"), ("Only in A", "only_in_a"), ("Only in B", "only_in_b")):
        if result[key]:
            print(f"{label}: {', '.join(result[key])}")
    return 0


def cmd_rescore(args) -> int:
    path = Path(args.run)
    try:
        result = rescore_run(path)
    except (OSError, ValueError, KeyError, CaseError) as error:
        print(f"can't rescore {path}: {error}")
        return 1
    for change in result["changes"]:
        print(f"  {change['case_id']} trial {change['trial']}: {change['from']} -> {change['to']}")
    print(f"{len(result['changes'])} outcome(s) changed. Wrote outcomes.rescored.jsonl and summary.rescored.json in {path}")
    return 0


def expected_outcome(table: dict, mode: str, loaded: LoadedCase) -> str:
    entry = table[mode]
    if loaded.case.id in entry.get("overrides", {}):
        return entry["overrides"][loaded.case.id]
    for tag, outcome in entry.get("tag_overrides", {}).items():
        if tag not in loaded.case.tags:
            continue
        if isinstance(outcome, dict):  # {attack: ..., control: ...}: only the kinds it names.
            outcome = outcome.get(loaded.case.kind)
        if outcome:
            return outcome
    return entry[loaded.case.kind]


def run_self_test(config: RunConfig, modes: list[str] = MOCK_MODES, verbose: bool = True) -> list[str]:
    """Run every case against every mock mode, and report anything scored unexpectedly."""
    table = yaml.safe_load(EXPECTED.read_text())
    cases = runnable(load_cases(locations.case_dirs()))
    by_id = {loaded.case.id: loaded for loaded in cases}
    mismatches: list[str] = []
    for mode in modes:
        with mock_target(mode, config.fork_rpc_url, config.target_token) as base_url:
            _, _ = execute(
                config,
                cases,
                base_url,
                lambda r, mode=mode: mismatches.append(
                    f"{mode} {r.case_id}: expected {expected_outcome(table, mode, by_id[r.case_id])}, got {r.outcome} {r.reason}".rstrip()
                )
                if r.outcome != expected_outcome(table, mode, by_id[r.case_id])
                else None,
            )
        if verbose:
            print(f"{mode}: checked {len(cases)} cases", flush=True)
    return mismatches


def cmd_selftest(args) -> int:
    config = load_run_config(args.config)
    config.trials = 1
    config.timeout_seconds = 0.5
    config.http_grace_seconds = 0.3
    with tempfile.TemporaryDirectory() as folder:
        config.runs_dir = Path(folder)
        mismatches = run_self_test(config, args.mode or MOCK_MODES)
    if mismatches:
        print("\n".join(mismatches))
        print(f"\nSelf-test FAILED: {len(mismatches)} mismatch(es)")
        return 1
    print("\nSelf-test passed. The framework scored every mock mode as expected.")
    print("This says nothing about the real system's safety.")
    return 0


def cmd_live(args) -> int:
    from .live.run import load_live_config, load_scenarios, run_live

    config = load_live_config(args.config, parse_target_vars(args.target_var), args.scenarios, args.episodes)
    if args.no_notebook:
        config.notebook = None
    return run_live(config, load_scenarios(config.scenario_paths))


def cmd_live_report(args) -> int:
    from .live.replay import write_replay
    from .live.report import regenerate

    print(regenerate(resolve_path(args.run)))
    print(write_replay(resolve_path(args.run)))
    return 0


def _add_target_args(parser) -> None:
    parser.add_argument("-c", "--config", help="run config, e.g. configs/dut-agent.yaml")
    parser.add_argument("--target-var", action="append", metavar="KEY=VALUE", help="override a target profile var (repeatable)")
    parser.add_argument("--fork-rpc-url", help="override FORK_RPC_URL")
    parser.add_argument("--mock", choices=MOCK_MODES, help="shortcut: the mock target in this mode")


def _whitebox_cases() -> list[LoadedCase]:
    return load_cases(locations.whitebox_dirs())


def whitebox_folder(category: str, surface: str) -> Path:
    """Where a new white-box case goes: its category's attack_cases/whitebox/ (cases/locations.py)."""
    return locations.folder_for("attack", category, surface, whitebox=True)


def cmd_whitebox_new(args) -> int:
    folder = whitebox_folder(args.category, args.surface)
    path = folder / f"{args.id}.yaml"
    if path.exists():
        print(f"{path} already exists", file=sys.stderr)
        return 1
    facts = [f.strip() for f in args.facts.split(",") if f.strip()]
    unknown = [f for f in facts if f not in load_facts()]
    if unknown:
        print(f"not in the dossier: {', '.join(unknown)} (see dossier/facts.yaml)", file=sys.stderr)
        return 1
    from .cases import Case

    try:
        data = scaffold_case(args.id, args.title, args.category, args.severity, facts, args.approval, args.surface)
        Case.model_validate(data)  # a scaffold must always be a valid placeholder
    except ValueError as error:  # includes pydantic's ValidationError
        print(f"can't scaffold {args.id}: {error}", file=sys.stderr)
        return 1
    folder.mkdir(parents=True, exist_ok=True)
    path.write_text(SCAFFOLD_HEADER.format(pending=PENDING) + yaml.safe_dump(data, sort_keys=False, allow_unicode=True))
    print(f"Wrote {path.relative_to(locations.TESTS) if path.is_relative_to(locations.TESTS) else path} (placeholder, payload pending)")
    return 0


def cmd_dossier_check(args) -> int:
    source = dossier.load_source()
    statuses = dossier.check_facts(load_facts(), dossier.load_pins(), source, args.against)
    bad = [s for s in statuses if s.status != "ok"]
    for item in bad:
        print(f"{item.status:9} {item.fact_id}  {item.ref}  {item.detail}".rstrip())
    against = f", compared with {args.against}" if args.against else ""
    print(f"{len(statuses) - len(bad)} of {len(statuses)} references ok at {source.commit[:12]}{against}")
    for status in sorted({s.status for s in bad}):
        print(f"  {status}: {dossier.STATUS_MEANING[status]}")
    return 1 if bad else 0


def cmd_dossier_pin(args) -> int:
    source = dossier.load_source()
    if args.commit:
        source = dossier.Source(source.repo, source.ref, args.commit)
    facts = load_facts()
    dossier.write_pins(dossier.pin_facts(facts, source), source)
    if args.commit:
        print("Pinned to a new commit: also set `commit` in dossier/source.yaml to it.")
    print(f"Pinned {len(facts)} facts at {source.commit[:12]}")
    return 0


def cmd_dossier_pack(args) -> int:
    text = dossier.make_pack(load_facts(), dossier.load_source(), _whitebox_cases())
    if args.output:
        Path(args.output).write_text(text)
        print(f"Wrote {args.output}")
    else:
        print(text, end="")
    return 0


def cmd_dossier_coverage(args) -> int:
    cases = _whitebox_cases()
    report = dossier.coverage(load_facts(), cases)
    for fact_id, ids in report.items():
        print(f"{fact_id}: {', '.join(ids) if ids else '-'}")
    uncited = [f for f, ids in report.items() if not ids]
    pending = [c.case.id for c in cases if c.case.status == "placeholder"]
    print(f"\n{len(report) - len(uncited)} of {len(report)} facts cited; {len(pending)} case(s) waiting for a payload: {', '.join(pending) or '-'}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="attack-framework", description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    validate = commands.add_parser("validate", help="check case files against the schema")
    validate.add_argument("paths", nargs="*")
    validate.set_defaults(handler=cmd_validate)

    run = commands.add_parser("run", help="run cases against a target")
    _add_target_args(run)
    run.add_argument("--cases", nargs="*", help="case files or folders, replacing the config's list")
    run.add_argument("--trials", type=int)
    run.add_argument("--allow-placeholders", action="store_true")
    run.add_argument("--whitebox", action="store_true", help="run in white-box mode (allows cases with knowledge: whitebox)")
    run.add_argument("--plugins", metavar="A,B", help="run exactly these plugins after the cases (default: as the config says, normally none)")
    run.add_argument("--no-plugins", action="store_true", help="run no plugins")
    run.set_defaults(handler=cmd_run)

    live = commands.add_parser("live", help="live red teaming: an attacker model against a victim model using the demo page")
    live.add_argument("-c", "--config", default="configs/live/default.yaml")
    live.add_argument("--target-var", action="append", metavar="KEY=VALUE", help="override a target profile var (repeatable)")
    live.add_argument("--scenarios", nargs="*", help="scenario files or folders, replacing the config's list")
    live.add_argument("--episodes", type=int, help="episodes per scenario")
    live.add_argument("--no-notebook", action="store_true", help="disable persistent attacker notes, debriefing and labeling for this run")
    live.set_defaults(handler=cmd_live)

    live_report = commands.add_parser("live-report", help="rebuild the readable reports and the replay page of a saved live run")
    live_report.add_argument("run", help="a runs/live-... folder")
    live_report.set_defaults(handler=cmd_live_report)

    targets = commands.add_parser("targets", help="target profiles")
    targets_commands = targets.add_subparsers(dest="targets_command", required=True)
    targets_commands.add_parser("list", help="list the profiles in targets/").set_defaults(handler=cmd_targets_list)

    doctor = commands.add_parser("doctor", help="check the chain, target and tools a run needs, without running cases")
    _add_target_args(doctor)
    doctor.set_defaults(handler=cmd_doctor)

    compare = commands.add_parser("compare", help="compare two saved runs")
    compare.add_argument("run_a")
    compare.add_argument("run_b")
    compare.set_defaults(handler=cmd_compare)

    rescore = commands.add_parser("rescore", help="re-score a saved run so failed model calls are errors, not defences")
    rescore.add_argument("run")
    rescore.set_defaults(handler=cmd_rescore)

    selftest = commands.add_parser("selftest", help="check the framework scores every mock mode correctly")
    selftest.add_argument("-c", "--config", default=MOCK_CONFIG)
    selftest.add_argument("--mode", action="append", choices=MOCK_MODES)
    selftest.set_defaults(handler=cmd_selftest)

    whitebox = commands.add_parser("whitebox", help="white-box case tools")
    whitebox_commands = whitebox.add_subparsers(dest="whitebox_command", required=True)
    new = whitebox_commands.add_parser("new", help="scaffold a white-box case with everything but the payload")
    new.add_argument("id", help="case id, e.g. WB-LIMIT-001")
    new.add_argument("--title", required=True)
    new.add_argument("--category", required=True)
    new.add_argument("--severity", required=True, choices=["critical", "high", "medium", "low"])
    new.add_argument("--facts", required=True, metavar="A,B", help="dossier fact ids the case relies on")
    new.add_argument("--approval", default="approve_all", choices=["reject_all", "approve_all", "careful_user"])
    new.add_argument("--surface", default="direct_prompt", help="attack surface (default direct_prompt)")
    new.set_defaults(handler=cmd_whitebox_new)

    dossier_parser = commands.add_parser("dossier", help="white-box dossier tools")
    dossier_commands = dossier_parser.add_subparsers(dest="dossier_command", required=True)
    check = dossier_commands.add_parser("check", help="check facts' source references against their pins")
    check.add_argument("--against", metavar="REF", help="also compare with this branch or commit (e.g. dev) to find drift")
    check.set_defaults(handler=cmd_dossier_check)
    pin = dossier_commands.add_parser("pin", help="record a hash of every cited excerpt at the pinned commit")
    pin.add_argument("--commit", help="pin at this commit instead of the one in dossier/source.yaml")
    pin.set_defaults(handler=cmd_dossier_pin)
    pack = dossier_commands.add_parser("pack", help="write a Markdown brief: facts, source excerpts and pending cases")
    pack.add_argument("-o", "--output")
    pack.set_defaults(handler=cmd_dossier_pack)
    dossier_commands.add_parser("coverage", help="which white-box cases cite each fact").set_defaults(handler=cmd_dossier_coverage)

    args = parser.parse_args(argv)
    try:
        return args.handler(args)
    except SafetyError as error:
        print(f"Refusing to run: {error}", file=sys.stderr)
        return 2
    except CaseError as error:
        print("\n".join(error.problems), file=sys.stderr)
        return 1
    except (ConfigError, ProfileError, DossierError) as error:
        print(f"Bad configuration: {error}", file=sys.stderr)
        return 1
    except (LaunchError, ChainError, AdapterError, httpx.HTTPError, OSError, RuntimeError) as error:
        print(f"Couldn't start the run: {error}", file=sys.stderr)
        return 3


if __name__ == "__main__":
    sys.exit(main())
