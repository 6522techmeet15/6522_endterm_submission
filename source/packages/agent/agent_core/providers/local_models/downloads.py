"""Download curated GGUF models into our own models folder. The only code that writes model files."""

import hashlib
import os
import shutil
import sys
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

_CHUNK = 1024 * 1024
APP_NAME = "ethereum-ai-access-layer"


def default_models_dir() -> Path:
    """Where our own models live. LOCAL_MODELS_DIR overrides the per-OS app data folder."""
    if env := os.environ.get("LOCAL_MODELS_DIR"):
        return Path(env)
    if sys.platform == "win32":
        base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
    elif sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
    else:
        base = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share")
    return base / APP_NAME / "models"


@dataclass(frozen=True)
class CatalogEntry:
    id: str
    repo: str  # Hugging Face repo
    file: str  # a single GGUF file in that repo
    sha256: str  # from the Hugging Face API (LFS oid); checked after download
    size_bytes: int
    min_ram_gb: int

    @property
    def url(self) -> str:
        return f"https://huggingface.co/{self.repo}/resolve/main/{self.file}"


# The one model we offer for download for now: qwen3:8b, the default local model (ethps.toml), as a GGUF.
CATALOG = [
    CatalogEntry(
        id="qwen3-8b-q4",
        repo="Qwen/Qwen3-8B-GGUF",
        file="Qwen3-8B-Q4_K_M.gguf",
        sha256="d98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785",
        size_bytes=5_027_783_488,
        min_ram_gb=16,
    ),
]


class DownloadError(Exception):
    pass


def download(
    entry: CatalogEntry,
    models_dir: Path,
    on_progress: Callable[[int, int], None] | None = None,
) -> Path:
    """Download `entry` into `models_dir` and return its path.

    Resumes a partial `.part` file, verifies size and sha256, then renames into place, so a
    file with the final name is always complete. Blocking: run it in a thread from async code.
    """
    models_dir.mkdir(parents=True, exist_ok=True)
    target = models_dir / entry.file
    if target.exists():
        return target
    part = target.with_name(target.name + ".part")

    have = part.stat().st_size if part.exists() else 0
    if have > entry.size_bytes:
        part.unlink()
        have = 0
    if shutil.disk_usage(models_dir).free < entry.size_bytes - have:
        raise DownloadError(f"not enough free disk space for {entry.file}")

    digest = hashlib.sha256()
    if have:
        with part.open("rb") as f:
            while chunk := f.read(_CHUNK):
                digest.update(chunk)

    request = urllib.request.Request(entry.url, headers={"Range": f"bytes={have}-"} if have else {})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            if have and response.status != 206:  # server ignored the range: start over
                have = 0
                digest = hashlib.sha256()
            with part.open("ab" if have else "wb") as f:
                while chunk := response.read(_CHUNK):
                    f.write(chunk)
                    digest.update(chunk)
                    have += len(chunk)
                    if on_progress:
                        on_progress(have, entry.size_bytes)
    except OSError as e:  # network errors included; the .part file is kept for resuming
        raise DownloadError(f"download of {entry.file} failed: {e}") from e

    if have != entry.size_bytes or digest.hexdigest() != entry.sha256:
        part.unlink()
        raise DownloadError(f"{entry.file} failed verification; the partial file was removed")
    os.replace(part, target)
    return target
