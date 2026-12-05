"""The cases family on the framework: the attack framework's YAML cases, run as they are (cases/run.py).

Import-light: the framework and its cases load only when a command needs them.
"""

from __future__ import annotations

import argparse
from pathlib import Path

from redteam.framework.family import Family, register_family

MAX_TRIALS = 20
DEFAULT_CONFIGS = ["mock-selftest"]  # the one config that needs no dut and no model: it tests the framework itself


@register_family
class CasesFamily(Family):
    name = "cases"
    title = "Cases"
    summary = "the attack framework's YAML cases, run unchanged by its own runner (configs/*.yaml)"
    list_action = "configs"

    def catalogue(self) -> list[dict]:
        from redteam.cases.run import run_configs

        return [dict(row) for row in run_configs()]

    def describe(self, row: dict) -> str:
        return f"{row['id']:<24} {row['mode']:<9} {row['target']:<22} {row['title']}"

    def page_info(self) -> dict:
        from redteam.cases.run import case_catalogue

        return {**super().page_info(), "cases": [dict(row) for row in case_catalogue()], "default_configs": DEFAULT_CONFIGS}

    def add_run_arguments(self, parser: argparse.ArgumentParser) -> None:
        parser.add_argument("--configs", nargs="*", help=f"framework run configs, one lane each (default: {' '.join(DEFAULT_CONFIGS)}; "
                                                         "see `redteam cases configs`)")
        parser.add_argument("--trials", type=int, help="trials per case (default: each config's own)")
        parser.add_argument("--cases", nargs="*", metavar="CASE_ID", help="run only these cases (ids, e.g. ALA-001), not the config's list")
        parser.add_argument("--target-var", action="append", metavar="KEY=VALUE",
                            help="passed to the framework as is: override a target profile var (repeatable)")

    def _options(self, configs: list[str] | None, trials, target_vars: list[str] | None, cases: list[str] | None = None) -> dict:
        from redteam.cases.run import check_cases, check_configs

        chosen = check_configs(list(configs)) if configs else list(DEFAULT_CONFIGS)
        trials = None if trials in (None, "") else max(1, min(MAX_TRIALS, int(trials)))
        bad = [v for v in target_vars or [] if "=" not in str(v)]
        if bad:
            raise ValueError(f"--target-var takes KEY=VALUE, got {', '.join(bad)}")
        options = {"configs": chosen, "trials": trials, "target_vars": [str(v) for v in target_vars or []], "parallel": 1}
        if cases:
            options["cases"] = [row["id"] for row in check_cases([str(c) for c in cases])]
        return options

    def options_from_args(self, args: argparse.Namespace) -> dict:
        try:
            return self._options(args.configs, args.trials, args.target_var, args.cases)
        except ValueError as error:
            raise SystemExit(str(error)) from None

    def options_from_page(self, body: dict) -> dict:
        known = {row["id"] for row in self.catalogue()}
        wanted = [c for c in body.get("configs") or [] if isinstance(c, str) and c in known]  # unknown names are dropped
        cases = body.get("cases")
        if cases is not None and not (isinstance(cases, list) and all(isinstance(c, str) for c in cases)):
            raise ValueError("cases must be a list of case ids")
        # Target vars are a command-line option only (each lane adds what its setup needs: run.default_target_vars).
        # Unknown case ids are refused, not dropped: a rerun must run what was asked.
        return self._options(wanted or None, body.get("trials"), None, cases)

    def create(self, options: dict) -> Path:
        from redteam.cases.run import create

        return create(options)

    def run(self, path: Path) -> None:
        from redteam.cases.run import run_suite

        run_suite(path)

    def run_lane(self, path: Path, label: str) -> None:
        from redteam.cases.run import run_lane

        run_lane(path, label)

    def rescore(self, path: Path) -> list[str]:
        from redteam.cases.run import rescore_suite

        return rescore_suite(path)
