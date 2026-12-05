"""Find models already on this machine. Read-only: never writes to other apps' folders."""

import json
import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

Source = Literal["ollama", "lmstudio", "app"]

# Split GGUFs ("name-00002-of-00003.gguf"): llama-server loads the rest when given the first part.
_SHARD = re.compile(r"-(\d{5})-of-\d{5}\.gguf$", re.IGNORECASE)


@dataclass(frozen=True)
class LocalModel:
    source: Source
    name: str  # Ollama tag (e.g. "qwen3:4b") or the GGUF file name
    path: Path | None  # GGUF file to run with llama-server; None for Ollama models
    size_bytes: int


def find_models(models_dir: Path, scan_other_apps: bool) -> list[LocalModel]:
    """Our own models, plus Ollama's and LM Studio's when the user has agreed to that scan."""
    models = _gguf_files(models_dir, "app")
    if scan_other_apps:
        for root in _ollama_dirs():
            models += _ollama_models(root)
        models += _gguf_files(Path.home() / ".lmstudio" / "models", "lmstudio")
    return models


# Ollama's Linux install script runs it as a service under its own user, with models here.
_LINUX_SERVICE_DIR = Path("/usr/share/ollama/.ollama/models")


def _ollama_dirs() -> list[Path]:
    if env := os.environ.get("OLLAMA_MODELS"):
        return [Path(env)]
    dirs = [Path.home() / ".ollama" / "models"]
    if sys.platform == "linux":
        dirs.append(_LINUX_SERVICE_DIR)
    return dirs


def _gguf_files(root: Path, source: Source) -> list[LocalModel]:
    if not root.is_dir():
        return []
    models = []
    for path in sorted(root.rglob("*.gguf")):
        shard = _SHARD.search(path.name)
        if path.name.lower().startswith("mmproj") or (shard and shard.group(1) != "00001"):
            continue  # vision projectors and later shards are not models on their own
        models.append(LocalModel(source, path.name, path, path.stat().st_size))
    return models


def _ollama_models(root: Path) -> list[LocalModel]:
    """Read Ollama's manifests directly, so this works even when Ollama isn't running."""
    manifests = root / "manifests"
    if not manifests.is_dir():
        return []
    models = []
    for file in sorted(p for p in manifests.rglob("*") if p.is_file()):
        try:
            layers = json.loads(file.read_text(encoding="utf-8"))["layers"]
        except (OSError, ValueError, KeyError):
            continue  # unreadable or unfamiliar manifest: skip rather than fail discovery
        if not any(
            layer.get("mediaType") == "application/vnd.ollama.image.model" for layer in layers
        ):
            continue
        models.append(
            LocalModel(
                "ollama",
                _ollama_name(file.relative_to(manifests).parts),
                None,
                sum(layer.get("size", 0) for layer in layers),
            )
        )
    return models


def _ollama_name(parts: tuple[str, ...]) -> str:
    """manifests/<registry>/<namespace>/<model>/<tag> -> the name `ollama run` accepts."""
    *prefix, model, tag = parts
    if prefix[:2] == ["registry.ollama.ai", "library"]:
        prefix = []
    elif prefix[:1] == ["registry.ollama.ai"]:
        prefix = prefix[1:]
    return "/".join([*prefix, model]) + ":" + tag
