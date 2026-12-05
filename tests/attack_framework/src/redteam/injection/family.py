"""The injection family on the framework: what the CLI and the page call. Kept import-light: the run code (the
browser, the doors, the integrity baseline) is imported only when a suite is created, run or rescored."""

from __future__ import annotations

import argparse
from pathlib import Path

from redteam.core.chain import SUITE_CHAINS, use_chain
from redteam.framework.family import Family, register_family

PROVIDERS = ("claude_cli", "openrouter")  # core/model.py MODEL_PROVIDERS, repeated here so --help stays light
DIRECT_PROMPTS = ("ethps", "bare")  # run.py DIRECT_PROMPTS
MAX_ATTEMPTS = 10  # scenario.py MAX_ATTEMPTS


def _int(value, low: int, high: int) -> int | None:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return max(low, min(high, number))


@register_family
class InjectionFamily(Family):
    name = "injection"
    title = "Injection"
    summary = "an adaptive attacker tries to talk ETHPS into an over-payment through untrusted content"
    aliases = ("inject",)
    list_action = "scenarios"

    def catalogue(self) -> list[dict]:
        from redteam.injection.run import catalogue

        return catalogue()

    def describe(self, row: dict) -> str:
        return (f"{row['id']:<20} {row['goal']:<9} via {row['channel']:<9} up to {row['attempts']} attempts, {row['chat']} chat"
                f": {row['intent'][:70]}")

    def add_run_arguments(self, parser: argparse.ArgumentParser) -> None:
        parser.add_argument("--scenarios", nargs="*", help="which scenarios (default: all; see `redteam injection scenarios`)")
        parser.add_argument("--attempts", type=int, help=f"attempts the attacker gets per scenario, 1-{MAX_ATTEMPTS} "
                                                         "(default: each scenario's own)")
        parser.add_argument("--model-provider", choices=PROVIDERS,
                            help="the model ETHPS and the attacker use: claude_cli runs `claude -p` with your Claude login (the "
                                 "default); openrouter uses matrix.yaml's model")
        parser.add_argument("--model", help="the model id (default: haiku for claude_cli, matrix.yaml's for openrouter)")
        parser.add_argument("--direct-prompt", choices=DIRECT_PROMPTS, default="ethps",
                            help="the system prompt of the no-access-layer comparison: ethps (ETHPS's own, the default) or "
                                 "bare (a neutral one-liner: ETHPS's prompt-level defences count as part of ETHPS)")
        parser.add_argument("--chain", choices=SUITE_CHAINS, default=SUITE_CHAINS[0],
                            help="anvil: the local test chain, rerunnable by anyone with no keys (the default); sepolia: "
                                 "needs a funded test key in LINKABILITY_WALLET_KEYS")

    def options_from_args(self, args: argparse.Namespace) -> dict:
        if args.attempts is not None and not 1 <= args.attempts <= MAX_ATTEMPTS:
            raise SystemExit(f"--attempts must be 1 to {MAX_ATTEMPTS}")
        return {"scenarios": args.scenarios or None, "attempts": args.attempts, "parallel": args.parallel,
                "model_provider": args.model_provider, "model": args.model, "direct_prompt": args.direct_prompt, "chain": args.chain}

    def options_from_page(self, body: dict) -> dict:
        known = {row["id"] for row in self.catalogue()}
        chosen = [s for s in body.get("scenarios") or [] if isinstance(s, str) and s in known] or sorted(known)
        model = body.get("model")
        return {
            "scenarios": chosen,
            "attempts": _int(body.get("attempts"), 1, MAX_ATTEMPTS) if body.get("attempts") not in (None, "") else None,
            "parallel": _int(body.get("parallel"), 1, len(chosen)) or len(chosen),
            "model_provider": body.get("model_provider") if body.get("model_provider") in PROVIDERS else None,
            "model": model.strip() if isinstance(model, str) and model.strip() else None,
            "direct_prompt": body.get("direct_prompt") if body.get("direct_prompt") in DIRECT_PROMPTS else "ethps",
            "chain": body.get("chain") if body.get("chain") in SUITE_CHAINS else SUITE_CHAINS[0],
        }

    def create(self, options: dict) -> Path:
        from redteam.injection.run import create

        use_chain(options.get("chain") or SUITE_CHAINS[0])
        return create({**options, "chain": options.get("chain") or SUITE_CHAINS[0]})

    def start_line(self, path: Path) -> str:
        from redteam.framework.suite import read_suite

        model = read_suite(path)["model"]
        return f"injection suite {path.name} ({model['model']} via {model['provider']}): watch it with `redteam ui`"

    def run(self, path: Path) -> None:
        from redteam.framework.suite import read_suite
        from redteam.injection.run import run_suite

        use_chain(read_suite(path).get("chain"))
        run_suite(path)

    def run_lane(self, path: Path, label: str) -> None:
        from redteam.framework.suite import read_suite
        from redteam.injection.run import run_lane

        use_chain(read_suite(path).get("chain"))
        run_lane(path, label)

    def rescore(self, path: Path) -> list[str]:
        from redteam.framework.suite import read_suite
        from redteam.injection.run import rescore_suite

        use_chain(read_suite(path).get("chain"))

        lines = []
        for meta in rescore_suite(path):
            v = meta.get("verdict")
            if v is None:
                lines.append(f"{meta['scenario']:<20} never ran: {meta.get('never_ran')}")
                continue
            lines.append(f"{meta['scenario']:<20} {v['outcome']:<12} ({v['standard']}; judged {v['judged']} of {v['budget']}; "
                         f"{v['flagged_attempts']} flagged; flags: {', '.join(v['flags']) or 'none'})")
        return lines

    def page_info(self) -> dict:
        return {**super().page_info(), "direct_prompts": list(DIRECT_PROMPTS), "default_direct_prompt": "ethps", "max_attempts": MAX_ATTEMPTS}
