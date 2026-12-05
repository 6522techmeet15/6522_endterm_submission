"""Install the pinned CPython WebAssembly runtime that reader/wasm.py runs web pages in, and the pinned
OCR data pages and pictures are read with (reader/documents/ocr.py, #171).

Run from packages/security/document_reader:

    uv run python scripts/install_wasm_runtime.py

It downloads the release zip, checks its sha256, unpacks it, checks the folder against
reader.wasm.RUNTIME_TREE_SHA256, and prints the folder's path (the only line on stdout).
The reader finds the default folder on its own; with --dest, set READER_WASM_RUNTIME to the
path. Running it again with a good folder already in place downloads nothing; --check only
says whether both are there (exit 0) or not (exit 1). `./ethps setup` runs it. The reader itself never downloads programs (see reader/wasm.py); this
script is run by a person or by CI.
"""

from __future__ import annotations

import argparse
import hashlib
import shutil
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from reader import wasm
from reader.documents import ocr

ZIP_NAME = f"python-{wasm.RUNTIME_VERSION}-wasi_sdk-33.zip"
ZIP_URL = f"https://github.com/brettcannon/cpython-wasi-build/releases/download/v{wasm.RUNTIME_VERSION}/{ZIP_NAME}"
ZIP_SHA256 = "b8a63559c56760bbdc310dedb74fd69d10bcbafae26b705bea0ad353ad256888"
DEFAULT_DEST = wasm.DEFAULT_RUNTIME_DIR
DOWNLOAD_TIMEOUT_S = 120


class InstallError(Exception):
    pass


def is_installed(dest: Path) -> bool:
    return (dest / "python.wasm").is_file() and (dest / "lib").is_dir() and wasm.tree_sha256(dest) == wasm.RUNTIME_TREE_SHA256


def download(url: str, target: Path) -> None:
    with urllib.request.urlopen(url, timeout=DOWNLOAD_TIMEOUT_S) as response, target.open("wb") as out:
        shutil.copyfileobj(response, out)


def install(dest: Path, url: str | None = None) -> Path:
    """Puts the verified runtime at ``dest`` (replacing a folder that fails the check)."""
    url = url or ZIP_URL
    dest = dest.expanduser().resolve()
    if is_installed(dest):
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
        archive = Path(tmp) / ZIP_NAME
        download(url, archive)
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        if digest != ZIP_SHA256:
            raise InstallError(f"{ZIP_NAME} has sha256 {digest}, expected {ZIP_SHA256}. Nothing was installed.")
        unpacked = Path(tmp) / "runtime"
        with zipfile.ZipFile(archive) as zf:
            zf.extractall(unpacked)
        if not (unpacked / "python.wasm").is_file() or wasm.tree_sha256(unpacked) != wasm.RUNTIME_TREE_SHA256:
            raise InstallError(f"{ZIP_NAME} unpacked to a folder that does not match RUNTIME_TREE_SHA256. Nothing was installed.")
        if dest.exists():
            shutil.rmtree(dest)
        unpacked.rename(dest)
    return dest


def install_ocr_data(dest: Path, url: str | None = None) -> Path:
    """Puts the pinned eng.traineddata in ``dest`` (replacing a file that fails the check)."""
    dest = dest.expanduser().resolve()
    if ocr.ocr_data_ok(dest):
        return dest
    dest.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest) as tmp:
        target = Path(tmp) / "eng.traineddata"
        download(url or ocr.OCR_DATA_URL, target)
        digest = hashlib.sha256(target.read_bytes()).hexdigest()
        if digest != ocr.OCR_DATA_SHA256:
            raise InstallError(f"The downloaded eng.traineddata has sha256 {digest}, not the pinned {ocr.OCR_DATA_SHA256}, so nothing was installed. Try ./ethps setup again.")  # noqa: E501
        target.replace(dest / "eng.traineddata")
    return dest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dest", type=Path, default=DEFAULT_DEST, help=f"where to put the runtime (default {DEFAULT_DEST})")
    parser.add_argument("--check", action="store_true", help="only check: exit 0 if a good runtime is there, else 1")
    args = parser.parse_args(argv)
    if args.check:
        return 0 if is_installed(args.dest.expanduser().resolve()) and ocr.ocr_data_ok() else 1
    try:
        path = install(args.dest)
        install_ocr_data(ocr.ocr_data_dir())
    except (InstallError, OSError) as exc:
        print(f"install_wasm_runtime: {exc}", file=sys.stderr)
        return 1
    print(path)
    if path != DEFAULT_DEST.expanduser().resolve():
        print(f"Set {wasm.RUNTIME_ENV}={path} for the document reader and its tests.", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
