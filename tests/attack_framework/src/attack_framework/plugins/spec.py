"""Plugin manifests (plugins/<name>/plugin.yaml): discovery and availability checks."""

from __future__ import annotations

import shutil
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from ..chain import is_loopback_url

MANIFEST = "plugin.yaml"


class PluginSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str
    version: str = "0"
    description: str = ""
    kind: Literal["subprocess", "http"]
    command: list[str] | None = None  # subprocess: run in the plugin's folder
    url: str | None = None  # http: a loopback service the plugin runs itself
    import_command: list[str] | None = None  # optional: prints case drafts as a JSON list
    env: dict[str, str] = Field(default_factory=dict)
    timeout_s: float = 600.0
    outputs: list[str] = Field(default_factory=list)  # globs, relative to out_dir
    folder: Path | None = None
    broken: str | None = None  # set by discover when the manifest is invalid

    @model_validator(mode="after")
    def _needs_a_way_to_run(self):
        if self.broken is None:
            if self.kind == "subprocess" and not self.command:
                raise ValueError("a subprocess plugin needs `command`")
            if self.kind == "http" and not self.url:
                raise ValueError("an http plugin needs `url`")
        return self


@dataclass(frozen=True)
class Availability:
    ok: bool
    reason: str = ""


def discover(root: Path) -> dict[str, PluginSpec]:
    """Every folder under root with a plugin.yaml. A broken manifest is returned marked, never raised."""
    specs: dict[str, PluginSpec] = {}
    if not Path(root).is_dir():
        return specs
    for manifest in sorted(Path(root).glob(f"*/{MANIFEST}")):
        folder = manifest.parent
        data: object = None
        try:
            data = yaml.safe_load(manifest.read_text()) or {}
            spec = PluginSpec.model_validate({**data, "folder": folder})
        except (yaml.YAMLError, ValidationError, TypeError) as error:
            name = data.get("name", folder.name) if isinstance(data, dict) else folder.name
            detail = "; ".join(f"{'.'.join(map(str, e['loc']))}: {e['msg']}" for e in error.errors()) if isinstance(error, ValidationError) else str(error)
            spec = PluginSpec.model_construct(name=str(name), kind="subprocess", folder=folder, broken=f"invalid {MANIFEST}: {detail}")
        specs[spec.name] = spec
    return specs


def resolve_executable(spec: PluginSpec, first: str) -> str | None:
    if first == "${python}":
        return sys.executable
    local = (spec.folder or Path(".")) / first
    if local.exists():
        return str(local)
    return shutil.which(first)


def check(spec: PluginSpec) -> Availability:
    if spec.broken:
        return Availability(False, spec.broken)
    if spec.kind == "subprocess":
        if resolve_executable(spec, spec.command[0]) is None:
            return Availability(False, f"{spec.command[0]} isn't installed or isn't on PATH")
        return Availability(True)
    if not is_loopback_url(spec.url):
        return Availability(False, f"refused: {spec.url} isn't on loopback")
    return Availability(True)
