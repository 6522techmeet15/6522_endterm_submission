"""redteam: attacks on the ETHPS wallet, in families (identity, integrity, injection, and any added later).

Every family
  redteam <family> list                         what it can run (scenarios, rules, attacks)
  redteam <family> run [options]                a suite: preflight, wallets, one lane per item, live on the page
  redteam <family> rescore <suite-dir>          verdicts again from a saved suite, after a judge fix
  redteam <family> exec <suite-dir>             run a suite already created (the page starts suites this way)
  redteam lane <family> <suite-dir> <label>     one lane (a suite starts these)
  redteam stop                                  stop the running suite, whoever started it

Shared
  redteam ui [--port 8800]                      the suite page: start and watch suites of every family, live
  redteam preflight [--configs C0 C4]           what a run needs on this machine, and what is missing
  redteam env C5 [--run-dir D]                  the system's environment for a configuration
  redteam observe C5                            start that configuration's observer doors (Ctrl+C stops)

`redteam <family> run --help` shows a family's options. Families add their own commands too (identity's
`attacks`, `crowd`, `dossier`, ...): see `redteam --help`. Docs: README.md and docs/redteam/.
"""

from __future__ import annotations

import argparse
import os
import sys
import time
from pathlib import Path

# Each command imports what it needs when it runs: `redteam --help` loads only the families' small `family`
# modules, never the browser, the chain readers or a family's run code.


def cmd_ui(args: argparse.Namespace) -> int:
    from redteam.server import serve

    serve(args.port)
    return 0


def cmd_preflight(args: argparse.Namespace) -> int:
    from redteam.core.lanes import preflight

    checks = preflight(args.configs or None)
    for c in checks:
        mark = "ok  " if c.ok else ("opt " if c.optional else "MISS")
        needs = f"  (needed by {', '.join(c.needed_by)})" if c.needed_by else ""
        print(f"{mark} {c.name:<17} {c.detail}{needs}")
    return 0 if all(c.ok or c.optional for c in checks) else 1


def cmd_env(args: argparse.Namespace) -> int:
    from redteam.core.matrix import get_config

    config = get_config(args.config)
    env = config.system_env()
    if args.run_dir:
        env["CONTACTS_DB"] = str(Path(args.run_dir).resolve() / "contacts.db")
    print(f"# {config.name}: {config.title}")
    for key, value in env.items():
        print(f"{key}={value}")
    return 0


def cmd_observe(args: argparse.Namespace) -> int:
    from redteam.core.matrix import get_config
    from redteam.core.runs import new_run_dir, read_meta, start_observer, write_meta
    from redteam.core.signer import Signer

    config = get_config(args.config)
    run_dir = Path(args.run_dir) if args.run_dir else new_run_dir(config.name)
    run_dir.mkdir(parents=True, exist_ok=True)
    signer = Signer.from_env(config.chain.chain_id) if os.environ.get("LINKABILITY_WALLET_KEYS") else None
    observer, observed = start_observer(config, run_dir, signer=signer, tor_control=not args.no_tor_control)
    write_meta(run_dir, {"run": run_dir.name, "config": config.name, "title": config.title, "chain": config.chain.name,
                         "window_s": config.defaults["window_s"], "t0": time.time(), **observed})
    print(f"observing into {run_dir}")
    for door in observed["doors"]:
        print(f"  {door['vantage']:<15} 127.0.0.1:{door['port']} -> {door['upstream']} (party sees: {door['party_sees']})")
    if signer is not None:
        from redteam.core.observe import WALLET_SECRET, WALLET_SECRET_HEADER

        # The wallet door signs only for a caller with this header; it is made for this process and dies with it.
        print(f"  signing on the wallet door needs the header {WALLET_SECRET_HEADER}: {WALLET_SECRET}")
    print("Ctrl+C to stop")
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        observer.stop()
        write_meta(run_dir, {**read_meta(run_dir), "t1": time.time()})
    return 0


def cmd_stop(_: argparse.Namespace) -> int:
    from redteam.framework.suite import holder, stop_suite, suites_root

    current = holder()
    if not current or not current.get("suite"):
        print("no suite is running")
        return 0
    print(f"stopping suite {current['suite']} (pid {current.get('pid')})")
    stop_suite(suites_root() / current["suite"])
    return 0


def cmd_lane(args: argparse.Namespace) -> int:
    from redteam.framework.family import instance

    instance(args.family).run_lane(Path(args.suite), args.label)
    return 0


def family_command(args: argparse.Namespace) -> int:
    family = args.family_obj
    action = "list" if args.action in ("list", family.list_action) else args.action
    if action == "list":
        for row in family.catalogue():
            print(family.describe(row))
        return 0
    if action in ("exec", "rescore"):
        if not args.path:
            raise SystemExit(f"redteam {family.name} {action} needs the suite folder")
        if action == "exec":
            family.run(Path(args.path))
        else:
            for line in family.rescore(Path(args.path)):
                print(line)
        return 0
    path = family.create(family.options_from_args(args))
    print(family.start_line(path))
    family.run(path)
    return 0


def parser() -> argparse.ArgumentParser:
    from redteam.core.matrix import load_matrix
    from redteam.framework.family import load_families

    names = list(load_matrix())
    families = load_families()
    top = argparse.ArgumentParser(prog="redteam", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = top.add_subparsers(dest="command", required=True)

    p = sub.add_parser("ui", help="the suite page")
    p.add_argument("--port", type=int, default=8800)
    p.set_defaults(func=cmd_ui)
    p = sub.add_parser("preflight", help="what a run needs on this machine")
    p.add_argument("--configs", nargs="*", choices=names)
    p.set_defaults(func=cmd_preflight)
    p = sub.add_parser("env", help="the system's environment for a configuration")
    p.add_argument("config", choices=names)
    p.add_argument("--run-dir")
    p.set_defaults(func=cmd_env)
    p = sub.add_parser("observe", help="start a configuration's observer doors")
    p.add_argument("config", choices=names)
    p.add_argument("--run-dir")
    p.add_argument("--no-tor-control", action="store_true")
    p.set_defaults(func=cmd_observe)
    sub.add_parser("stop", help="stop the running suite, whoever started it").set_defaults(func=cmd_stop)
    p = sub.add_parser("lane", help="one lane of a suite (a suite starts these)")
    p.add_argument("family", choices=families.names())
    p.add_argument("suite")
    p.add_argument("label")
    p.set_defaults(func=cmd_lane)

    for family in families:
        p = sub.add_parser(family.name, aliases=list(family.aliases), help=f"{family.title.lower()}: {family.summary}" if family.summary else family.title)
        actions = ["list", "run", "exec", "rescore"] + ([family.list_action] if family.list_action != "list" else [])
        p.add_argument("action", nargs="?", choices=actions, default="run")
        p.add_argument("path", nargs="?", help="exec / rescore: the suite folder")
        p.add_argument("--parallel", type=int, help="lanes at once (default: all)")
        family.add_run_arguments(p)
        p.set_defaults(func=family_command, family_obj=family)
        family.add_commands(sub)
    return top


def main(argv: list[str] | None = None) -> int:
    # The .env is already read: core/paths.py reads it on import, before any workspace path is computed.
    args = parser().parse_args(argv)
    return int(args.func(args) or 0)


if __name__ == "__main__":
    sys.exit(main())
