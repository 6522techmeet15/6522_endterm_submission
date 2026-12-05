"""Every path the red-team harness uses, in one place, so moving a module never breaks a path.

Two kinds of path:

- **Package data** (committed, read-only at run time): the YAML that drives a run lives inside the package,
  next to the code that reads it (`core/data/`, `<family>/data/`), so it ships with the package and is found
  the same way wherever the package is installed.
- **Workspace** (per checkout): run output, the `.env` with test keys, and local tools. These hang off the
  repository root, which is where the commands are run from.

The `.env` is read here, before any workspace path is computed, so REDTEAM_ROOT and REDTEAM_SUITES set in it
take effect. Real environment variables always win over the file.

Docs are in `docs/redteam/`.
"""

from __future__ import annotations

import os
from pathlib import Path

PACKAGE = Path(__file__).resolve().parents[1]  # .../src/redteam
CHECKOUT = PACKAGE.parents[1]  # the repository this package sits in (src/ layout)

CORE_DATA = PACKAGE / "core" / "data"  # chains.yaml, matrix.yaml, target.yaml (shared by every family)
IDENTITY_DATA = PACKAGE / "identity" / "data"  # scenarios/, dossier/, knowledge.yaml
INTEGRITY_DATA = PACKAGE / "integrity" / "data"  # scenarios/
INJECTION_DATA = PACKAGE / "injection" / "data"  # scenarios/
UI_DIR = PACKAGE / "core" / "ui"

CHAINS_PATH = CORE_DATA / "chains.yaml"
MATRIX_PATH = CORE_DATA / "matrix.yaml"
TARGET_PATH = CORE_DATA / "target.yaml"


def load_dotenv(path: Path) -> None:
    """KEY=VALUE lines from a .env file, without overriding the real environment."""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                value = value[1:-1]
            os.environ.setdefault(key.strip(), value)


# The checkout's own .env first: it may move the workspace (REDTEAM_ROOT), whose .env is then read as well.
# REDTEAM_NO_DOTENV=1 skips both (the tests set it, so a developer's keys never reach them).
READ_DOTENV = os.environ.get("REDTEAM_NO_DOTENV") != "1"
if READ_DOTENV:
    load_dotenv(CHECKOUT / ".env")
ROOT = Path(os.environ["REDTEAM_ROOT"]).resolve() if os.environ.get("REDTEAM_ROOT") else CHECKOUT
ENV_FILE = ROOT / ".env"
if READ_DOTENV and ROOT != CHECKOUT:
    load_dotenv(ENV_FILE)
TOOLS = ROOT / ".tools"  # Playwright's browsers, pytest scratch

RUNS = ROOT / "runs" / "redteam"
# One suites folder for every family, so the page lists them side by side.
SUITES = Path(os.environ["REDTEAM_SUITES"]).resolve() if os.environ.get("REDTEAM_SUITES") else RUNS / "suites"
