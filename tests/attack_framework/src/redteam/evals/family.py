"""The evals family: the repo's evaluation scripts in tests/ (normal requests on a real model, the offline suite),
run unchanged on the suite page (evals/run.py).

Import-light: the scripts' case files load only when a command needs them.
"""

from __future__ import annotations

import argparse
from pathlib import Path

from redteam.framework.family import Family, register_family

MAX_RUNS = 10


@register_family
class EvalsFamily(Family):
    name = "evals"
    title = "Evaluations"
    summary = "the repo's own evaluation scripts in tests/: normal requests on a real model, and the offline suite"

    def catalogue(self) -> list[dict]:
        from redteam.evals.run import CATEGORIES

        return [{"id": "usefulness", "title": "Normal requests on a real model"},
                *({"id": f"offline-{c}", "title": f"Code checks: {c}"} for c in CATEGORIES)]

    def page_info(self) -> dict:
        from redteam.evals.run import DEFAULT_MODEL, ollama_models

        # The wallet's own model: never an uncensored one, which is only there to write attacks (core/model.py LOCAL_ATTACKER).
        wallet_models = [m for m in ollama_models() if "abliterated" not in m]
        return {**super().page_info(), "models": wallet_models, "default_model": DEFAULT_MODEL}

    def add_run_arguments(self, parser: argparse.ArgumentParser) -> None:
        parser.add_argument("--eval", choices=["usefulness", "offline"], default="usefulness")
        parser.add_argument("--cases", nargs="*", metavar="CASE_ID", help="usefulness: case ids (one case set)")
        parser.add_argument("--model", help="usefulness: the local model the chat server uses")
        parser.add_argument("--runs", type=int, help="usefulness: runs per case")
        parser.add_argument("--categories", nargs="*", help="offline: tests/run.sh categories (default: all)")

    def _options(self, kind, cases, model, runs, categories) -> dict:
        from redteam.evals.run import CATEGORIES, DEFAULT_MODEL, check_cases, check_model

        if kind == "usefulness":
            if not cases:
                raise ValueError("pick at least one normal-request case")
            rows = check_cases([str(c) for c in cases])
            runs = max(1, min(MAX_RUNS, int(runs or 1)))
            return {"eval": "usefulness", "cases": [r["id"] for r in rows], "model": check_model(str(model or DEFAULT_MODEL)), "runs": runs, "parallel": 1}
        if kind == "offline":
            bad = [c for c in categories or [] if c not in CATEGORIES]
            if bad:
                raise ValueError(f"no category {', '.join(bad)}; have {', '.join(CATEGORIES)}")
            return {"eval": "offline", "categories": list(categories or CATEGORIES), "parallel": 1}
        raise ValueError("eval must be usefulness or offline")

    def options_from_args(self, args: argparse.Namespace) -> dict:
        try:
            return self._options(args.eval, args.cases, args.model, args.runs, args.categories)
        except ValueError as error:
            raise SystemExit(str(error)) from None

    def options_from_page(self, body: dict) -> dict:
        lists = [body.get(k) for k in ("cases", "categories")]
        if any(v is not None and not (isinstance(v, list) and all(isinstance(x, str) for x in v)) for v in lists):
            raise ValueError("cases and categories must be lists of names")
        return self._options(body.get("eval"), body.get("cases"), body.get("model"), body.get("runs"), body.get("categories"))

    def create(self, options: dict) -> Path:
        from redteam.evals.run import create

        return create(options)

    def run(self, path: Path) -> None:
        from redteam.evals.run import run_suite

        run_suite(path)

    def run_lane(self, path: Path, label: str) -> None:
        from redteam.evals.run import run_lane

        run_lane(path, label)

    def rescore(self, path: Path) -> list[str]:
        from redteam.evals.run import rescore_suite

        return rescore_suite(path)
