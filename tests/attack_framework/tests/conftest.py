import os

# The red-team harness (src/redteam) reads .env on import; its tests never read the developer's keys.
os.environ["REDTEAM_NO_DOTENV"] = "1"

import pytest  # noqa: E402

from attack_framework.config import ROOT  # noqa: E402

# Playwright's browsers live inside this folder (scripts/install-browser.sh), never in ~/.cache.
os.environ.setdefault("PLAYWRIGHT_BROWSERS_PATH", str(ROOT / ".tools" / "ms-playwright"))


def dut_ready() -> bool:
    """True when the dut named by targets/demo-web.yaml (its dut_path var) exists with node_modules."""
    from pathlib import Path

    from attack_framework.targets.profile import load_profile

    profile = load_profile("targets/demo-web.yaml", {"fork_rpc_url": "http://127.0.0.1:8545", "token": "unused"})
    return (Path(str(profile.vars["dut_path"])) / "node_modules").is_dir()


@pytest.fixture(autouse=True)
def _suite_chain_stays_per_test():
    """A suite sets LINKABILITY_CHAIN for its process (core/chain.py use_chain); a test that makes one must not leave
    its chain to the next test."""
    before = os.environ.get("LINKABILITY_CHAIN")
    yield
    if before is None:
        os.environ.pop("LINKABILITY_CHAIN", None)
    else:
        os.environ["LINKABILITY_CHAIN"] = before
