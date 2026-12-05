"""agent_core.settings.data_dir: where user data lives (.env, ethps.local.toml, contacts.db).

The same cases run in tests/shared/config/install.test.ts against install.mjs, so the Node and Python sides
cannot disagree about which .env a server reads.
"""

import json
from pathlib import Path

import pytest

from agent_core import settings

SHARED = json.loads((settings.REPO_ROOT / "packages" / "contracts" / "install" / "cases.json").read_text(encoding="utf-8"))
CASES = SHARED["cases"]
HOMES = SHARED["homes"]
LAYOUT = json.loads(settings.INSTALL_LAYOUT_FILE.read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_shared_cases(case: dict, tmp_path: Path) -> None:
    places = {"<root>": tmp_path / "code", "<data>": tmp_path / "data", "<env>": tmp_path / "env", "<home>": tmp_path / "home"}
    places["<home>/data"] = places["<home>"] / LAYOUT["dataFolder"]
    root = places["<root>"]
    root.mkdir()
    marker = case["marker"]
    if isinstance(marker, str):
        (root / LAYOUT["marker"]).write_text(marker, encoding="utf-8")
    elif marker is not None:
        filled = {k: str(places[v]) if v in places else v for k, v in marker.items()}
        (root / LAYOUT["marker"]).write_text(json.dumps(filled), encoding="utf-8")
    env = {LAYOUT["homeEnv"]: str(places["<home>"])}
    if case["env"] is not None:
        env[LAYOUT["dataDirEnv"]] = str(places.get(case["env"], case["env"]))
    assert settings.data_dir(root, env) == places[case["expected"]]


@pytest.mark.parametrize("case", HOMES, ids=[c["name"] for c in HOMES])
def test_shared_homes(case: dict) -> None:
    assert settings.ethps_home(case["env"], case["platform"], Path(case["home"])) == Path(*case["expected"])


def test_this_clone_keeps_its_data_here() -> None:
    assert settings.DATA_DIR == settings.REPO_ROOT


def test_a_sandbox_without_the_layout_keeps_data_in_the_code_folder(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The document reader's container and bubblewrap sandboxes import settings with only part of the
    repository: a missing layout.json must not stop the import (it once did, and the reader fell back to its
    weakest sandbox)."""
    monkeypatch.setattr(settings, "INSTALL_LAYOUT_FILE", tmp_path / "missing.json")
    settings.install_layout.cache_clear()
    try:
        assert settings.install_layout() is None
        assert settings.data_dir(tmp_path, {LAYOUT["dataDirEnv"]: "/elsewhere"}) == tmp_path
    finally:
        settings.install_layout.cache_clear()
