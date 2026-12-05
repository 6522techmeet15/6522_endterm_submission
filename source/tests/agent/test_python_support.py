"""Each Python project allows only Pythons its locked onnxruntime has a wheel for: a new .venv on Python 3.15 could not
install onnxruntime 1.32.0, so setup and install stopped."""

import re
import tomllib
from pathlib import Path

import pytest
from packaging.specifiers import SpecifierSet

SOURCE = Path(__file__).resolve().parents[2]


@pytest.mark.parametrize("project", ["packages/agent", "packages/security/document_reader"])
def test_every_allowed_python_has_an_onnxruntime_wheel(project: str) -> None:
    folder = SOURCE / project
    allowed = SpecifierSet(tomllib.loads((folder / "pyproject.toml").read_text())["project"]["requires-python"])
    (onnxruntime,) = [p for p in tomllib.loads((folder / "uv.lock").read_text())["package"] if p["name"] == "onnxruntime"]
    wheels = {int(m) for w in onnxruntime["wheels"] for m in re.findall(r"-cp3(\d+)-", w["url"])}
    missing = [f"3.{minor}" for minor in range(12, 40) if f"3.{minor}" in allowed and minor not in wheels]
    assert not missing, f"{project} allows Python {', '.join(missing)}, which onnxruntime has no wheel for"
