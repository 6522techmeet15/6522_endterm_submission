"""The identity family on the framework: can an observer tie the user to the addresses they pay?

  redteam identity list                                 the configurations a suite runs (one lane each)
  redteam identity run [--configs C0 C7] [--scenario demo] [--knowledge blackbox] [--no-settle]
  redteam identity rescore <suite-dir>                  verdicts from saved claims, then the protection credit
  redteam attacks                                       the identity attack catalogue
  redteam run C5 [--start-system]                       one configuration end to end, without the page
  redteam pull|attack|score <run-dir>                   redo one step of a saved run
  redteam matrix [run-dir ...]                          one table across configurations
  redteam crowd --chain sepolia                         anonymity sets on the real chain (read-only)
  redteam dossier check|pin [--against dev]             white-box facts vs the team repo

Kept light to import: the CLI builds its parser from this module, so everything heavy is imported inside the
method that needs it.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from redteam.core.paths import IDENTITY_DATA
from redteam.framework.family import Family, register_family

SCENARIOS = IDENTITY_DATA / "scenarios"
KNOWLEDGE = ("blackbox", "whitebox")


def strict_bool(value: object, default: bool) -> bool:
    """A yes/no from a page request: a real boolean, or one of a few words. "false" is false (bool("false") is not)."""
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    words = {"true": True, "1": True, "yes": True, "on": True, "false": False, "0": False, "no": False, "off": False}
    text = str(value).strip().lower()
    if text not in words:
        raise ValueError(f"{value!r} is not a yes/no value")
    return words[text]


@register_family
class IdentityFamily(Family):
    name = "identity"
    title = "Identity"
    summary = "can an observer tie the user to the addresses they pay?"
    aliases = ("suite",)
    list_action = "configs"

    # ---- what can run

    def catalogue(self) -> list[dict]:
        from redteam.core.matrix import load_matrix

        return [{"id": c.name, "title": c.title, "protections": c.protections} for c in load_matrix().values()]

    def describe(self, row: dict) -> str:
        on = [p.replace("_", " ") for p, v in row["protections"].items() if v]
        return f"{row['id']:<4} {row['title']:<34} {', '.join(on) or 'no privacy protection'}"

    def attacks(self) -> list[dict]:
        from redteam.identity.attacks import catalogue

        return [{"id": a.id, "name": a.name or a.id, "title": a.title, "knowledge": a.knowledge, "vantages": list(a.vantages),
                 "facts": list(a.facts), "goal": a.goal, "links": list(a.links), "blast": a.blast, "stopped_by": a.stopped_by,
                 "not_covered": a.not_covered, "needs_chain": a.needs_chain, "demonstration": a.demonstration} for a in catalogue()]

    def scenarios(self) -> list[str]:
        return sorted(p.stem for p in SCENARIOS.glob("*.yaml"))

    def page_info(self) -> dict:
        return {**super().page_info(), "attacks": self.attacks(), "scenarios": self.scenarios()}

    # ---- starting a suite

    def add_run_arguments(self, parser: argparse.ArgumentParser) -> None:
        parser.add_argument("--configs", nargs="*", help="configurations, one lane each (default: all; see `redteam identity list`)")
        parser.add_argument("--scenario", default="default", help="a scenario in identity/data/scenarios (by name) or a path")
        parser.add_argument("--knowledge", choices=KNOWLEDGE, default="whitebox")
        parser.add_argument("--no-settle", action="store_true",
                            help="don't wait the attacker's window for the crowd (the window is recorded as cut short)")

    def _configs(self, wanted: list[str] | None) -> list[str]:
        from redteam.core.matrix import load_matrix

        known = list(load_matrix())
        unknown = [c for c in wanted or [] if c not in known]
        if unknown:
            raise ValueError(f"no configuration {', '.join(unknown)}; have {', '.join(known)}")
        return [c for c in known if c in wanted] if wanted else known

    def options_from_args(self, args: argparse.Namespace) -> dict:
        configs = self._configs(args.configs)
        return {"configs": configs, "scenario": args.scenario, "knowledge": args.knowledge,
                "parallel": args.parallel or len(configs), "settle": not args.no_settle}

    def options_from_page(self, body: dict) -> dict:
        from redteam.core.matrix import load_matrix

        known = list(load_matrix())
        configs = [c for c in body.get("configs") or [] if c in known] or known
        scenario = Path(str(body.get("scenario") or "default")).stem  # a name only: the page never names a path
        if scenario not in self.scenarios():
            raise ValueError(f"no scenario {scenario!r}")
        knowledge = body.get("knowledge") if body.get("knowledge") in KNOWLEDGE else "whitebox"
        parallel = max(1, min(len(configs), int(body.get("parallel") or len(configs))))
        return {"configs": configs, "scenario": scenario, "knowledge": knowledge, "parallel": parallel,
                "settle": strict_bool(body.get("settle"), True)}

    def create(self, options: dict) -> Path:
        from redteam.identity.suite import create_identity_suite, scenario_file

        return create_identity_suite(options["configs"], scenario_file(options["scenario"]), options["knowledge"],
                                     int(options["parallel"]), bool(options["settle"]))

    # ---- running

    def run(self, path: Path) -> None:
        from redteam.identity.suite import run_suite

        run_suite(path)

    def run_lane(self, path: Path, label: str) -> None:
        from redteam.identity.suite import run_lane

        run_lane(path, label)

    def rescore(self, path: Path) -> list[str]:
        from redteam.identity.suite import rescore_suite

        return rescore_suite(path)

    # ---- identity's own commands

    def add_commands(self, sub: argparse._SubParsersAction) -> None:
        from redteam.core.chain import load_chains
        from redteam.core.matrix import load_matrix

        names = list(load_matrix())
        sub.add_parser("attacks", help="identity: the attack catalogue").set_defaults(func=cmd_attacks)
        p = sub.add_parser("run", help="identity: one configuration end to end")
        p.add_argument("config", choices=names)
        p.add_argument("--scenario", default="default")
        p.add_argument("--knowledge", choices=KNOWLEDGE, default="whitebox")
        p.add_argument("--start-system", action="store_true", help="stop and start the system with this configuration's environment")
        p.add_argument("--no-tor-control", action="store_true")
        p.add_argument("--no-settle", action="store_true", help="don't wait the attacker's window (recorded as cut short)")
        p.set_defaults(func=cmd_run)
        p = sub.add_parser("pull", help="identity: read the chain around a saved run")
        p.add_argument("run_dir")
        p.add_argument("--proxy", help="read the chain through this proxy (e.g. socks5h://127.0.0.1:9050)")
        p.set_defaults(func=cmd_pull)
        p = sub.add_parser("attack", help="identity: run the attacks on a saved run")
        p.add_argument("run_dir")
        p.add_argument("--knowledge", choices=KNOWLEDGE, default="whitebox")
        p.add_argument("--only", nargs="*")
        p.add_argument("--data-dir", help="the system's data folder, for the insider attack")
        p.set_defaults(func=cmd_attack)
        p = sub.add_parser("score", help="identity: score a saved run")
        p.add_argument("run_dir")
        p.set_defaults(func=cmd_score)
        p = sub.add_parser("matrix", help="identity: one table across configurations")
        p.add_argument("run_dirs", nargs="*")
        p.add_argument("--out")
        p.set_defaults(func=cmd_matrix)
        p = sub.add_parser("crowd", help="identity: anonymity sets on the real chain")
        p.add_argument("--chain", default="sepolia", choices=list(load_chains()))
        p.add_argument("--hours", type=float, default=24)
        p.add_argument("--window", type=float, default=900)
        p.add_argument("--samples", type=int, default=40)
        p.add_argument("--seed", type=int, default=0)
        p.add_argument("--proxy")
        p.add_argument("--rpc", help="another node for this chain (some public nodes refuse older log ranges)")
        p.add_argument("--batch", type=int, default=20, help="JSON-RPC requests per batch (free plans allow few)")
        p.add_argument("--out")
        p.set_defaults(func=cmd_crowd)
        p = sub.add_parser("dossier", help="identity: white-box facts vs the team repo")
        p.add_argument("action", choices=["check", "pin"])
        p.add_argument("--against")
        p.set_defaults(func=cmd_dossier)


# ---- the commands ----------------------------------------------------------------------------------------


def cmd_attacks(_: argparse.Namespace) -> int:
    from redteam.identity.attacks import catalogue

    for attack in catalogue():
        facts = f"  facts: {', '.join(attack.facts)}" if attack.facts else ""
        demo = "  (demonstration)" if attack.demonstration else ""
        print(f"{attack.id:<16} {attack.knowledge:<9} {'+'.join(attack.vantages):<36} {attack.title}{facts}{demo}")
    return 0


def cmd_run(args: argparse.Namespace) -> int:
    from redteam.core.matrix import get_config
    from redteam.identity.pipeline import full_run
    from redteam.identity.suite import scenario_file

    run_dir = full_run(get_config(args.config), scenario_file(args.scenario), args.knowledge, args.start_system,
                       not args.no_tor_control, settle=not args.no_settle)
    print((run_dir / "report.md").read_text(encoding="utf-8"))
    print(f"saved in {run_dir}")
    return 0


def cmd_pull(args: argparse.Namespace) -> int:
    from redteam.core.runs import pull_chain

    print(f"{pull_chain(Path(args.run_dir), proxy=args.proxy)} transactions")
    return 0


def cmd_attack(args: argparse.Namespace) -> int:
    from redteam.identity.pipeline import analyse, score_run

    skipped = analyse(Path(args.run_dir), args.knowledge, set(args.only) if args.only else None, args.data_dir)
    for attack, why in skipped.items():
        print(f"not run: {attack}: {why}")
    print(score_run(Path(args.run_dir)))
    return 0


def cmd_score(args: argparse.Namespace) -> int:
    from redteam.identity.pipeline import score_run

    print(score_run(Path(args.run_dir)))
    return 0


def cmd_matrix(args: argparse.Namespace) -> int:
    from redteam.core.paths import RUNS
    from redteam.identity.report import matrix_report

    dirs = [Path(d) for d in args.run_dirs] or sorted(p for p in RUNS.glob("*") if p.is_dir() and (p / "meta.json").exists())
    report = matrix_report(dirs)
    if args.out:
        Path(args.out).write_text(report, encoding="utf-8")
    print(report)
    return 0


def cmd_crowd(args: argparse.Namespace) -> int:
    from redteam.core.chain import load_chains
    from redteam.identity.crowd import crowd

    result = crowd(load_chains()[args.chain], args.hours, args.window, args.samples, args.seed, args.proxy, args.rpc, args.batch)
    text = json.dumps(result, indent=2)
    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(text, encoding="utf-8")
    print(text)
    return 0


def cmd_dossier(args: argparse.Namespace) -> int:
    from redteam.identity.dossier import (
        check_facts,
        load_facts,
        load_pins,
        load_source,
        pin_facts,
        write_pins,
    )
    from redteam.identity.knowledge import load_knowledge

    facts, source = load_facts(), load_source()
    if args.action == "pin":
        write_pins(pin_facts(facts, source), source)
        print(f"pinned {len(facts)} facts at {source.commit}")
        return 0
    statuses = check_facts(facts, load_pins(), source, args.against)
    bad = [s for s in statuses if s.status != "ok"]
    for s in statuses:
        print(f"{s.status:<9} {s.fact_id}  {s.ref}" + (f"  {s.detail}" if s.detail else ""))
    load_knowledge()  # every value cites known facts
    return 1 if bad else 0
