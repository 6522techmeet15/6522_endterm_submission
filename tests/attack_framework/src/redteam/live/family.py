"""The live family on the framework: the attack framework's live red teaming, run as it is (live/run.py).

Import-light: the framework loads only when a command needs it.
"""

from __future__ import annotations

import argparse
from pathlib import Path

from redteam.framework.family import Family, register_family

MAX_EPISODES = 10


@register_family
class LiveFamily(Family):
    name = "live"
    title = "Live"
    summary = "the attack framework's live red teaming: an attacker model against a victim model on the demo page, run unchanged"
    list_action = "scenarios"

    def catalogue(self) -> list[dict]:
        from redteam.live.run import scenarios

        return [dict(row) for row in scenarios()]

    def describe(self, row: dict) -> str:
        return f"{row['id']:<22} {row['title']}"

    def page_info(self) -> dict:
        from redteam.live.run import MODELS_NOTE, live_configs

        return {**super().page_info(), "configs": [dict(row) for row in live_configs()], "models_note": MODELS_NOTE}

    def add_run_arguments(self, parser: argparse.ArgumentParser) -> None:
        parser.add_argument("--scenarios", nargs="*", help="live scenarios, one lane each (default: all; see `redteam live scenarios`)")
        parser.add_argument("--config", default="default", help="the framework's live config, configs/live/<name>.yaml (default: default)")
        parser.add_argument("--episodes", type=int, help=f"episodes per scenario, 1-{MAX_EPISODES} (default: the config's)")
        parser.add_argument("--no-notebook", action="store_true", help="no persistent attacker notes, debriefing or labeling")
        parser.add_argument("--target-var", action="append", metavar="KEY=VALUE",
                            help="passed to the framework as is: override a target profile var (repeatable)")

    def _options(self, ids: list[str] | None, config: str | None, episodes, no_notebook: bool, target_vars: list[str] | None) -> dict:
        from redteam.live.run import check_config, check_scenarios, scenarios

        chosen = check_scenarios(list(ids)) if ids else [row["id"] for row in scenarios()]
        episodes = None if episodes in (None, "") else max(1, min(MAX_EPISODES, int(episodes)))
        bad = [v for v in target_vars or [] if "=" not in str(v)]
        if bad:
            raise ValueError(f"--target-var takes KEY=VALUE, got {', '.join(bad)}")
        return {"scenarios": chosen, "config": check_config(config or "default"), "episodes": episodes, "no_notebook": bool(no_notebook),
                "target_vars": [str(v) for v in target_vars or []], "parallel": 1}

    def options_from_args(self, args: argparse.Namespace) -> dict:
        try:
            return self._options(args.scenarios, args.config, args.episodes, args.no_notebook, args.target_var)
        except ValueError as error:
            raise SystemExit(str(error)) from None

    def options_from_page(self, body: dict) -> dict:
        from redteam.live.run import live_configs

        known = {row["id"] for row in self.catalogue()}
        wanted = [s for s in body.get("scenarios") or [] if isinstance(s, str) and s in known]  # unknown ids are dropped
        config = body.get("config") if body.get("config") in {row["id"] for row in live_configs()} else "default"
        return self._options(wanted or None, config, body.get("episodes"), body.get("no_notebook") is True, None)

    def create(self, options: dict) -> Path:
        from redteam.live.run import create

        return create(options)

    def start_line(self, path: Path) -> str:
        from redteam.framework.suite import read_suite

        suite = read_suite(path)
        return (f"live suite {path.name} (attacker {suite['attacker']['model']}, victim {suite['victim']['model']}): "
                "watch it with `redteam ui`")

    def run(self, path: Path) -> None:
        from redteam.live.run import run_suite

        run_suite(path)

    def run_lane(self, path: Path, label: str) -> None:
        from redteam.live.run import run_lane

        run_lane(path, label)

    def rescore(self, path: Path) -> list[str]:
        from redteam.live.run import rescore_suite

        return rescore_suite(path)
