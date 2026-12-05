"""scripts/install_wasm_runtime.py: installs only a runtime whose zip and folder both match the pins (#106)."""

from __future__ import annotations

import hashlib
import importlib.util
import zipfile
from pathlib import Path

import pytest

from reader import wasm
from tests.security.document_reader import conftest

_SCRIPT = Path(__file__).resolve().parents[3] / "packages" / "security" / "document_reader" / "scripts" / "install_wasm_runtime.py"
_spec = importlib.util.spec_from_file_location("install_wasm_runtime", _SCRIPT)
installer = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(installer)

FILES = {"python.wasm": b"\0asm fake", "lib/python3.15/os.py": b"# os\n"}


def _fake_release(tmp_path: Path) -> tuple[str, str, str]:
    """A zip shaped like the release: (file:// URL, its sha256, the unpacked folder's tree hash)."""
    archive = tmp_path / "release.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        for name, data in FILES.items():
            zf.writestr(name, data)
    folder = tmp_path / "expected"
    for name, data in FILES.items():
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        (folder / name).write_bytes(data)
    return archive.as_uri(), hashlib.sha256(archive.read_bytes()).hexdigest(), wasm.tree_sha256(folder)


@pytest.fixture
def release(tmp_path, monkeypatch):
    url, zip_sha, tree_sha = _fake_release(tmp_path)
    monkeypatch.setattr(installer, "ZIP_SHA256", zip_sha)
    monkeypatch.setattr(wasm, "RUNTIME_TREE_SHA256", tree_sha)
    return url


def test_installs_and_verifies(tmp_path, release):
    dest = installer.install(tmp_path / "rt", release)
    assert (dest / "python.wasm").read_bytes() == FILES["python.wasm"]
    assert installer.is_installed(dest)


def test_good_folder_is_kept_without_downloading(tmp_path, release, monkeypatch):
    dest = installer.install(tmp_path / "rt", release)
    monkeypatch.setattr(installer, "download", lambda *_: pytest.fail("downloaded again"))
    assert installer.install(dest, release) == dest


def test_zip_with_wrong_hash_installs_nothing(tmp_path, release, monkeypatch):
    monkeypatch.setattr(installer, "ZIP_SHA256", "0" * 64)
    with pytest.raises(installer.InstallError, match="sha256"):
        installer.install(tmp_path / "rt", release)
    assert not (tmp_path / "rt").exists()


def test_folder_not_matching_the_pin_installs_nothing(tmp_path, release, monkeypatch):
    monkeypatch.setattr(wasm, "RUNTIME_TREE_SHA256", "0" * 64)
    with pytest.raises(installer.InstallError, match="RUNTIME_TREE_SHA256"):
        installer.install(tmp_path / "rt", release)
    assert not (tmp_path / "rt").exists()


def test_tampered_folder_is_replaced(tmp_path, release):
    dest = installer.install(tmp_path / "rt", release)
    (dest / "lib" / "python3.15" / "os.py").write_bytes(b"import evil\n")
    assert not installer.is_installed(dest)
    installer.install(dest, release)
    assert installer.is_installed(dest)


def test_main_prints_only_the_path(tmp_path, release, monkeypatch, capsys):
    monkeypatch.setattr(installer, "ZIP_URL", release)
    assert installer.main(["--dest", str(tmp_path / "rt")]) == 0
    out = capsys.readouterr()
    assert out.out.strip() == str((tmp_path / "rt").resolve())
    assert wasm.RUNTIME_ENV in out.err


def test_main_installing_to_the_default_folder_needs_no_variable(tmp_path, release, monkeypatch, capsys):
    # The reader finds the default folder on its own, so there is nothing to set (#106).
    monkeypatch.setattr(installer, "ZIP_URL", release)
    monkeypatch.setattr(installer, "DEFAULT_DEST", tmp_path / "default")
    assert installer.main([]) == 0
    out = capsys.readouterr()
    assert out.out.strip() == str((tmp_path / "default").resolve())
    assert wasm.RUNTIME_ENV not in out.err


def test_check_reports_without_installing(tmp_path, release, monkeypatch):
    monkeypatch.setattr(installer, "ZIP_URL", release)
    dest = tmp_path / "rt"
    assert installer.main(["--check", "--dest", str(dest)]) == 1
    assert not dest.exists()
    assert installer.main(["--dest", str(dest)]) == 0
    assert installer.main(["--check", "--dest", str(dest)]) == 0


def test_main_reports_a_failure(tmp_path, release, monkeypatch, capsys):
    monkeypatch.setattr(installer, "ZIP_URL", release)
    monkeypatch.setattr(installer, "ZIP_SHA256", "0" * 64)
    assert installer.main(["--dest", str(tmp_path / "rt")]) == 1
    assert "Nothing was installed" in capsys.readouterr().err


def test_require_switch_names_unknown_levels():
    assert conftest.missing_levels({"wsam"}) == ["wsam (unknown level; use wasm, bwrap, container)"]


# --- the OCR data for reading pictures (#171) ---------------------------------------------------------


def test_the_ocr_data_is_installed_only_when_it_matches_its_pin(tmp_path, monkeypatch):
    from reader.documents import ocr

    source = tmp_path / "eng.traineddata"
    source.write_bytes(b"fake ocr data")
    dest = tmp_path / "tessdata"
    with pytest.raises(installer.InstallError, match="nothing was installed"):
        installer.install_ocr_data(dest, source.as_uri())
    assert not (dest / "eng.traineddata").exists()

    monkeypatch.setattr(ocr, "OCR_DATA_SHA256", hashlib.sha256(b"fake ocr data").hexdigest())
    assert installer.install_ocr_data(dest, source.as_uri()) == dest.resolve()
    assert ocr.ocr_data_ok(dest)
    source.unlink()  # already there: nothing is downloaded again
    assert installer.install_ocr_data(dest, source.as_uri()) == dest.resolve()
