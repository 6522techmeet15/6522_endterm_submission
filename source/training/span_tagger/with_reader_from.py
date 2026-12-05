"""Runs an eval script with packages/agent/span_reader taken from another git revision, so a reader can be
scored as that revision shipped it while everything else (masker, rules' callers, scoring) stays this
checkout's. Used to score GLiNER as dev shipped it after the tagger replaced it on this branch.

Run (from packages/agent, in its environment):
  uv run --locked python ../../training/span_tagger/with_reader_from.py <rev> \
      ../../../tests/information_extraction/privacy/run_eval.py --label <name> --span-reader --cases <cases>

The revision's span_reader is written to a temporary folder and imported before the script runs, so the
script's own `from span_reader import model` gets it. The revision and its commit are printed first.
"""

import runpy
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def git(*args: str) -> str:
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True, encoding="utf-8", check=True).stdout


def main() -> None:
    rev, script, rest = sys.argv[1], sys.argv[2], sys.argv[3:]
    commit = git("rev-parse", rev).strip()
    print(f"span_reader from {rev} ({commit})", flush=True)
    folder = Path(tempfile.mkdtemp(prefix="span_reader_"))
    pkg = folder / "span_reader"
    pkg.mkdir()
    for name in git("ls-tree", "--name-only", f"{commit}:packages/agent/span_reader").split():
        if name.endswith(".py"):
            (pkg / name).write_text(git("show", f"{commit}:packages/agent/span_reader/{name}"), encoding="utf-8")
    sys.path.insert(0, str(folder))
    sys.path.insert(1, str(ROOT / "packages" / "agent"))  # the rest of agent_core comes from this checkout
    import span_reader.model  # noqa: F401 - cached, so the script's import gets this revision's

    assert Path(span_reader.model.__file__).is_relative_to(folder)
    span_reader.model.LOAD_WAIT_S = 600  # a cold start can take longer than a request waits; reading is unchanged
    sys.argv = [script, *rest]
    runpy.run_path(script, run_name="__main__")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
