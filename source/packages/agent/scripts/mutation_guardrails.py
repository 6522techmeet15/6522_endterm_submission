"""Mutation testing for the guardrails (#106): changes llm_guardrails/ on purpose, one small change
at a time, and checks that a test fails. A change no test notices ("survived") is a gap in the tests.

Run from packages/agent (slow: about 3 s per change, tens of minutes in all):

    uv run python scripts/mutation_guardrails.py [--out DIR]

mutmut 2 edits the source files in place, so this never runs in your working tree: it unpacks the
last commit (git archive HEAD, so commit first) into a temporary folder, runs there, and copies the
HTML report and a summary to --out (default: reports/mutation/python at the repository root).
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

AGENT = Path(__file__).resolve().parents[1]
REPO = AGENT.parents[1]
# What the guardrails and their tests read: the agent, its tests, the shared detection rules and the settings.
ARCHIVE_PATHS = ["packages/agent", "tests/agent", "packages/contracts", "packages/shared", "ethps.toml"]
MUTATE = "llm_guardrails/"
TESTS = [
    "../../tests/agent/test_secret_detection.py",
    "../../tests/agent/test_detection_rules.py",
    "../../tests/agent/test_recovery_phrase.py",
    "../../tests/agent/test_injection.py",
    "../../tests/agent/test_hygiene.py",
    "../../tests/agent/test_guardrail_bypasses.py",
    "../../tests/agent/test_runner.py",
    "../../tests/agent/test_agent_core.py",
    "../../tests/agent/test_document_agents.py",
]


def run(cmd: list[str], cwd: Path, check: bool = True, capture: bool = False) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=cwd, check=check, text=True, capture_output=capture)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", type=Path, default=REPO / "reports" / "mutation" / "python")
    args = parser.parse_args(argv)
    out = args.out.resolve()

    with tempfile.TemporaryDirectory(prefix="ethps-mutation-") as tmp:
        root = Path(tmp)
        archive = root / "head.tar"
        run(["git", "archive", "--format=tar", f"--output={archive}", "HEAD", *ARCHIVE_PATHS], REPO)
        with tarfile.open(archive) as tar:
            tar.extractall(root, filter="data")
        agent = root / "packages" / "agent"
        run(["uv", "sync", "--locked", "--quiet", "--group", "dev", "--group", "mutation"], agent)
        runner = f"python -m pytest -x -q -p no:cacheprovider --assert=plain {' '.join(TESTS)}"
        # mutmut's exit code says which kinds of mutants it found, not whether it ran, so it is not checked.
        run(["uv", "run", "--no-sync", "mutmut", "run", "--paths-to-mutate", MUTATE, "--tests-dir", "../../tests/agent/",
             "--runner", runner, "--no-progress"], agent, check=False)  # fmt: skip
        results = run(["uv", "run", "--no-sync", "mutmut", "results"], agent, check=False, capture=True).stdout
        run(["uv", "run", "--no-sync", "mutmut", "html"], agent, check=False)
        out.mkdir(parents=True, exist_ok=True)
        (out / "results.txt").write_text(results)
        if (agent / "html").is_dir():
            shutil.copytree(agent / "html", out / "html", dirs_exist_ok=True)
    print(results)
    print(f"Report: {out / 'html' / 'index.html'}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
