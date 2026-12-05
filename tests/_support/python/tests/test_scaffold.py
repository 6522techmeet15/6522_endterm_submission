import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]  # the repo root: every tracked file


def test_no_real_key_fixture_is_committed() -> None:
    """A lightweight repository hygiene guard; secret scanning is also configured in CI."""
    forbidden_suffixes = {".pem", ".p12", ".pfx", ".keystore"}
    # Only files git tracks: ignored folders such as .venv legitimately contain CA bundles (.pem).
    tracked = subprocess.run(
        ["git", "ls-files", "-z"], cwd=ROOT, capture_output=True, check=True
    ).stdout.decode().split("\0")
    for name in filter(None, tracked):
        assert Path(name).suffix.lower() not in forbidden_suffixes, f"Suspicious key file: {name}"
