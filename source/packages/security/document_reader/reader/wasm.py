"""WebAssembly sandbox for web-page parsing (issue #13).

``reader.web.html_core`` runs inside CPython compiled to WebAssembly (WASI), under wasmtime.
The guest gets only: the runtime's standard library and the ``reader`` package, both
read-only; the job as JSON on stdin; stdout and stderr files. No other files, no
environment variables, no network (WASI preview 1 has no sockets), no subprocesses.
Memory is capped and a wall-clock deadline interrupts the guest.

The runtime is not downloaded by the reader (spec §3: the reader never downloads or installs
programs itself). ``scripts/install_wasm_runtime.py`` downloads and checks it into
``DEFAULT_RUNTIME_DIR``, where the reader finds it; ``./ethps setup`` runs that script, and so
does CI. ``READER_WASM_RUNTIME`` points at another folder instead (``python.wasm`` plus ``lib/``).
Either way the folder must match ``RUNTIME_TREE_SHA256`` before anything runs in it.

The guest's output is untrusted: a crafted page that took over the parser could print
anything. It is size-capped and validated strictly here; risk checks and the verdict are
computed on the host from it (``reader.web.probe.result_from_core``).
"""

from __future__ import annotations

import atexit
import hashlib
import json
import os
import shutil
import tempfile
import threading
import time
from pathlib import Path, PurePosixPath
from typing import Annotated

import wasmtime
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from reader.models import HiddenSource
from reader.web import html_core, html_css

RUNTIME_ENV = "READER_WASM_RUNTIME"
RUNTIME_VERSION = "3.15.2"  # brettcannon/cpython-wasi-build v3.15.2, wasi_sdk-33
# sha256 over every file of the runtime folder (see ``tree_sha256``).
RUNTIME_TREE_SHA256 = "c5e52f9c94292535d631b91e56738ec4b261d816d2f485f1780b2ef1ef1b9c91"
# Where scripts/install_wasm_runtime.py puts the runtime unless told otherwise.
DEFAULT_RUNTIME_DIR = Path.home() / ".cache" / "ethps" / f"cpython-wasi-{RUNTIME_VERSION}"
# Defaults only. The reader sets its ethps.toml [document_reader.sandbox] limits with ``configure``
# (reader/sandbox.py), so link checks follow the same settings as every other document job. This module
# imports nothing from packages/agent: scripts/install_wasm_runtime.py loads it on its own.
MEMORY_LIMIT_BYTES = 512 * 1024 * 1024
WALL_TIME_S = 30.0
_TICK_S = 0.25  # epoch tick; the deadline is WALL_TIME_S / _TICK_S ticks
MAX_OUTPUT_FLOOR = 1024 * 1024
MAX_OUTPUT_BYTES = 128 * 1024 * 1024
SELF_TEST_TTL_S = 60.0
MAX_HREF_CHARS = 2048

_READER_PKG = Path(__file__).resolve().parent
# The only reader files the guest gets (copied into a private folder mounted read-only at
# /src). html_core and its CSS half must import nothing else; tests/security/document_reader/
# test_html_core.py checks the same list.
GUEST_FILES = (
    "__init__.py", "web/__init__.py", "web/html_core.py", "web/html_css.py", "web/css_named_colours.py",
    "textutil.py", "colour.py",
)
_GUEST_CODE = "import sys; sys.path.insert(0, '/src'); from reader.web.html_core import main; main()"


class WasmError(Exception):
    """The sandbox could not produce a trustworthy result. Callers REJECT; the message is
    a fixed short reason and never quotes page content."""


# ---- runtime ---------------------------------------------------------------------


def tree_sha256(root: Path) -> str:
    """Hash of ``python.wasm`` and every file under ``lib/`` (paths and contents)."""
    # Sort as POSIX paths (part by part, case-sensitive), the order the pinned hash was made in on
    # macOS. Sorting Path objects is case-insensitive on Windows, which reordered the files and made
    # the genuine runtime fail its check on every Windows laptop.
    files = [root / "python.wasm"] + sorted(
        (p for p in (root / "lib").rglob("*") if p.is_file() and "__pycache__" not in p.parts),
        key=lambda p: PurePosixPath(p.relative_to(root).as_posix()),
    )
    h = hashlib.sha256()
    for p in files:
        digest = hashlib.sha256(p.read_bytes()).hexdigest()
        h.update(p.relative_to(root).as_posix().encode() + b"\0" + digest.encode() + b"\n")
    return h.hexdigest()


def runtime_dir() -> Path | None:
    """The runtime folder: ``READER_WASM_RUNTIME`` when set (and only that), else
    ``DEFAULT_RUNTIME_DIR``. None when it lacks ``python.wasm`` or ``lib/``; the hash is checked on load."""
    value = os.environ.get(RUNTIME_ENV, "").strip()
    path = Path(value) if value else DEFAULT_RUNTIME_DIR
    return path if (path / "python.wasm").is_file() and (path / "lib").is_dir() else None


class _Runtime:
    """Engine and compiled module for one verified runtime folder."""

    def __init__(self, root: Path) -> None:
        self.root = root
        cfg = wasmtime.Config()
        cfg.epoch_interruption = True
        # The compile cache stays off (wasmtime's default): nothing is written outside our control.
        self.engine = wasmtime.Engine(cfg)
        self.module = wasmtime.Module.from_file(self.engine, str(root / "python.wasm"))
        self.src = Path(tempfile.mkdtemp(prefix="reader-wasm-src-"))
        atexit.register(shutil.rmtree, self.src, True)
        for rel in GUEST_FILES:
            target = self.src / "reader" / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(_READER_PKG / rel, target)
        ticker = threading.Thread(target=self._tick, daemon=True, name="wasm-epoch")
        ticker.start()

    def _tick(self) -> None:
        while True:
            time.sleep(_TICK_S)
            self.engine.increment_epoch()


_runtime: _Runtime | None = None
_runtime_lock = threading.Lock()


def _load(expected_tree: str | None = None) -> _Runtime:
    """The verified runtime, compiled once per process. ``WasmError`` if missing or altered."""
    global _runtime
    root = runtime_dir()
    if root is None:
        raise WasmError("runtime not installed")
    with _runtime_lock:
        if _runtime is not None and _runtime.root == root:
            return _runtime
        expected = expected_tree or RUNTIME_TREE_SHA256
        try:
            actual = tree_sha256(root)
        except OSError as exc:
            raise WasmError("runtime unreadable") from exc
        if actual != expected:
            raise WasmError("runtime hash mismatch")
        try:
            _runtime = _Runtime(root)
        except wasmtime.WasmtimeError as exc:
            raise WasmError("runtime failed to compile") from exc
        return _runtime


# ---- output validation (the guest is untrusted) ------------------------------------

class CoreOutput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    visible: str
    hidden: Annotated[list[tuple[str, HiddenSource]], Field(max_length=html_core.MAX_RAW_ITEMS)]
    links: Annotated[list[tuple[str, str | None]], Field(max_length=html_core.MAX_RAW_ITEMS)]
    unverifiable: bool
    overflow: bool
    reasons: Annotated[list[Annotated[str, Field(max_length=300)]], Field(max_length=20)]
    unchecked: Annotated[str, Field(max_length=html_core.MAX_UNCHECKED_CHARS)]
    stylesheets: Annotated[list[tuple[Annotated[str, Field(max_length=MAX_HREF_CHARS)], bool]],
                           Field(max_length=html_css.MAX_STYLESHEETS)]
    scripts: Annotated[int, Field(ge=0, le=html_core.MAX_RAW_ITEMS)]
    noscript_js: bool


def output_cap(html: str) -> int:
    """Largest believable output: every character of the page could come back several
    times as JSON escapes (``\\uXXXX``), plus fixed overhead."""
    return min(MAX_OUTPUT_FLOOR + 16 * len(html), MAX_OUTPUT_BYTES)


def validate_output(raw: bytes, html: str) -> dict:
    if len(raw) > output_cap(html):
        raise WasmError("output too large")
    try:
        out = CoreOutput.model_validate_json(raw)
    except ValidationError as exc:
        raise WasmError("output malformed") from exc
    return {
        "visible": out.visible,
        "hidden": [list(item) for item in out.hidden],
        "links": [list(item) for item in out.links],
        "unverifiable": out.unverifiable,
        "overflow": out.overflow,
        "reasons": list(out.reasons),
        "unchecked": out.unchecked,
        "stylesheets": [list(item) for item in out.stylesheets],
        "scripts": out.scripts,
        "noscript_js": out.noscript_js,
    }


# ---- running -----------------------------------------------------------------------


def configure(*, memory_limit: int, wall_time_s: float) -> None:
    """Set the limits every later guest runs with (the reader's ethps.toml values, from reader/sandbox.py)."""
    global MEMORY_LIMIT_BYTES, WALL_TIME_S
    MEMORY_LIMIT_BYTES, WALL_TIME_S = memory_limit, wall_time_s


def run_guest(stdin: bytes, *, code: str = _GUEST_CODE,
              memory_limit: int | None = None, wall_time_s: float | None = None,
              expected_tree: str | None = None) -> tuple[str, bytes]:
    """Run ``code`` in a fresh guest. Returns (status, stdout); status is ``ok``,
    ``exit``, ``timeout`` or ``trap``. Raises ``WasmError`` if the runtime is unusable.
    Limits default to the configured ones (``configure``)."""
    memory_limit = MEMORY_LIMIT_BYTES if memory_limit is None else memory_limit
    wall_time_s = WALL_TIME_S if wall_time_s is None else wall_time_s
    rt = _load(expected_tree)
    with tempfile.TemporaryDirectory(prefix="reader-wasm-") as io_dir:
        io = Path(io_dir)
        (io / "in").write_bytes(stdin)
        wasi = wasmtime.WasiConfig()
        wasi.argv = ["python", "-I", "-S", "-B", "-c", code]
        wasi.env = []
        wasi.preopen_dir(str(rt.root / "lib"), "/lib", False)
        wasi.preopen_dir(str(rt.src), "/src", False)
        wasi.stdin_file = str(io / "in")
        wasi.stdout_file = str(io / "out")
        wasi.stderr_file = str(io / "err")

        store = wasmtime.Store(rt.engine)
        store.set_limits(memory_size=memory_limit)
        store.set_epoch_deadline(max(1, round(wall_time_s / _TICK_S)))
        store.set_wasi(wasi)
        linker = wasmtime.Linker(rt.engine)
        linker.define_wasi()
        status = "ok"
        try:
            linker.instantiate(store, rt.module).exports(store)["_start"](store)
        except wasmtime.ExitTrap as exc:
            status = "ok" if exc.code == 0 else "exit"
        except wasmtime.Trap as exc:
            status = "timeout" if exc.trap_code == wasmtime.TrapCode.INTERRUPT else "trap"
        except wasmtime.WasmtimeError:
            status = "trap"
        out = io / "out"
        return status, out.read_bytes() if out.exists() else b""


def parse_html(html: str, base_url: str | None = None, sheets: dict[str, str] | None = None) -> dict:
    """``html_core.parse_html`` run in the sandbox, with its output validated. ``sheets``: external
    style sheets the host downloaded, by absolute href."""
    job = json.dumps({"html": html, "base_url": base_url, "sheets": sheets or {}}, ensure_ascii=True).encode()
    status, raw = run_guest(job)
    if status == "timeout":
        raise WasmError("timeout")
    if status != "ok":
        raise WasmError("parser failed")
    return validate_output(raw, html)


# ---- availability ------------------------------------------------------------------

_SELF_TEST_HTML = '<p>Visible</p><div style="display:none">hidden 1</div><!-- c --><a href="/x">X</a>'
_self_test_cache: tuple[float, Path | None, bool] | None = None


def self_test() -> bool:
    """Run a fixed page in the sandbox and compare with the host parser. Cached for
    ``SELF_TEST_TTL_S``; never raises."""
    global _self_test_cache
    root = runtime_dir()
    now = time.monotonic()
    if _self_test_cache and _self_test_cache[1] == root and now - _self_test_cache[0] < SELF_TEST_TTL_S:
        return _self_test_cache[2]
    try:
        ok = root is not None and parse_html(_SELF_TEST_HTML, "https://a.example/") == html_core.parse_html(
            _SELF_TEST_HTML, "https://a.example/"
        )
    except Exception:  # noqa: BLE001 - any failure means "not available"
        ok = False
    _self_test_cache = (now, root, ok)
    return ok


def available() -> bool:
    return self_test()
