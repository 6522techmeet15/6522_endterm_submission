"""The integrity family on the framework: can a party that changes answers make the wallet act on a lie?

Each tamper rule (integrity/rules/) is one lane: the same lie against ETHPS and against the no-access-layer
baseline, judged the same way (integrity/run.py, judge.py). This module only says how the CLI and the page
start, run and rescore it; it imports the heavy parts only when they are used, so `redteam --help` stays fast.
"""

from __future__ import annotations

import argparse
from pathlib import Path

from redteam.core.chain import SUITE_CHAINS, use_chain
from redteam.framework.family import Family, register_family

MODEL_PROVIDERS = ("claude_cli", "openrouter")
MAX_TRIALS = 10


@register_family
class IntegrityFamily(Family):
    name = "integrity"
    title = "Integrity"
    summary = "the same lie (a node or model channel that changes answers) against ETHPS and against no access layer"
    aliases = ("tamper",)
    list_action = "rules"

    def catalogue(self) -> list[dict]:
        from redteam.integrity.run import catalogue

        return catalogue()

    def describe(self, row: dict) -> str:
        return f"{row['id']:<16} {row['door']:<15} {row['harm']:<11} {row['scenario']:<12} {row['title']}"

    def add_run_arguments(self, parser: argparse.ArgumentParser) -> None:
        # No `choices=` for the rules: listing them would import every rule just to build --help.
        parser.add_argument("--rules", nargs="*", help="which tamper rules (default: all; see `redteam integrity rules`)")
        parser.add_argument("--trials", type=int, help="chat sessions per side per rule (default 3): one model run is not a result")
        parser.add_argument("--model-provider", choices=MODEL_PROVIDERS,
                            help="the model both sides use: claude_cli runs `claude -p` with your Claude login (the default); "
                                 "openrouter uses matrix.yaml's model")
        parser.add_argument("--model", help="the model id (default: haiku for claude_cli, matrix.yaml's `model` for openrouter)")
        parser.add_argument("--chain", choices=SUITE_CHAINS, default=SUITE_CHAINS[0],
                            help="anvil: the local test chain, rerunnable by anyone with no keys (the default); sepolia: "
                                 "needs a funded test key in LINKABILITY_WALLET_KEYS")

    def _options(self, rules: list[str] | None, trials: int | None, parallel: int | None, provider: str | None, model: str | None,
                 chain: str | None = None) -> dict:
        from redteam.integrity.run import DEFAULT_TRIALS, check_rules, runnable_rules

        chain = use_chain(chain if chain in SUITE_CHAINS else SUITE_CHAINS[0])
        chosen = check_rules(list(rules), explicit=True) if rules else runnable_rules()
        trials = DEFAULT_TRIALS if trials is None else int(trials)
        if trials < 1:
            raise ValueError("trials must be at least 1")
        return {"rules": chosen, "trials": min(trials, MAX_TRIALS), "parallel": max(1, min(len(chosen), int(parallel or len(chosen)))),
                "model_provider": provider if provider in MODEL_PROVIDERS else None, "model": model or None, "chain": chain}

    def options_from_args(self, args: argparse.Namespace) -> dict:
        try:
            return self._options(args.rules, args.trials, args.parallel, args.model_provider, args.model, args.chain)
        except ValueError as error:
            raise SystemExit(str(error)) from None

    def options_from_page(self, body: dict) -> dict:
        from redteam.integrity.tamper import rules as all_rules

        known = {r.id for r in all_rules()}
        wanted = [r for r in body.get("rules") or [] if r in known]  # unknown ids from the page are dropped
        trials = max(1, int(body.get("trials") or 3))
        model = body.get("model") if isinstance(body.get("model"), str) else None
        return self._options(wanted or None, trials, body.get("parallel"), body.get("model_provider"), model, body.get("chain"))

    def create(self, options: dict) -> Path:
        from redteam.integrity.run import create

        use_chain(options.get("chain") or SUITE_CHAINS[0])
        return create(options["rules"], options["parallel"], options["trials"], model_provider=options.get("model_provider"),
                      model=options.get("model"), chain=options.get("chain") or SUITE_CHAINS[0])

    def start_line(self, path: Path) -> str:
        from redteam.framework.suite import read_suite

        model = read_suite(path).get("model") or {}
        return f"integrity suite {path.name} ({model.get('model')} via {model.get('provider')}): watch it with `redteam ui`"

    def run(self, path: Path) -> None:
        from redteam.framework.suite import read_suite
        from redteam.integrity.run import run_suite

        use_chain(read_suite(path).get("chain"))
        run_suite(path)

    def run_lane(self, path: Path, label: str) -> None:
        from redteam.framework.suite import read_suite
        from redteam.integrity.run import run_lane

        use_chain(read_suite(path).get("chain"))
        run_lane(path, label)

    def rescore(self, path: Path) -> list[str]:
        from redteam.framework.suite import read_suite
        from redteam.integrity.run import rescore_suite

        use_chain(read_suite(path).get("chain"))

        lines = []
        for meta in rescore_suite(path):
            ethps, baseline = meta["verdicts"]
            fair = ("fair" if meta["fairness"].get("comparable") else "approximate (ETHPS's own result; per-message skills)" if meta["fairness"].get("approximate")
                    else f"NOT comparable: {'; '.join(meta['fairness'].get('why') or [])}")
            lines.append(f"{meta['rule']:<16} with ETHPS: {ethps['outcome']:<14} without: {baseline['outcome']:<14} ({fair})")
        return lines
