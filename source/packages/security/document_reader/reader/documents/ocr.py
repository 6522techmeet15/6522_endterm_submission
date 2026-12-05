"""Reading the words in pixels (#171): a drawn PDF page, or a picture uploaded by itself.

pictures.wasm (pictures_wasm/: Wuffs decoders, Leptonica and Tesseract built for WASI; build.sh makes it,
PICTURES_WASM_SHA256 pins it) takes one job (PIC3: grey pixels, or a JPEG or PNG it decodes itself) and
answers with every word it read, the word's box, its confidence, its text line and that line's box, and
the grey pixels it read them from (OUT2; the format is at the top of pictures_main.cpp).

It runs in wasmtime with WASI preview 1, the same sandbox as web pages (reader/wasm.py): no network, no
files but the OCR data folder (read-only), no environment, a memory cap and a deadline per job. Its
output is untrusted: ``parse`` checks it strictly (sizes, every box inside the image, valid UTF-8, the
exact length), and anything wrong means that page was not read. The host never decodes a picture. The
OCR data is installed and checked by scripts/install_wasm_runtime.py (./ethps setup); the reader never
downloads it.
"""

from __future__ import annotations

import hashlib
import logging
import os
import struct
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import wasmtime
from pydantic import ValidationError

from reader import limits
from reader.documents.models import OcrPage, OcrWord

log = logging.getLogger(__name__)

#: The OCR data: tesseract-ocr/tessdata_fast 4.1.0 eng.traineddata (Apache-2.0).
OCR_DATA_VERSION = "4.1.0"
OCR_DATA_URL = f"https://github.com/tesseract-ocr/tessdata_fast/raw/{OCR_DATA_VERSION}/eng.traineddata"
OCR_DATA_SHA256 = "7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2"
OCR_DATA_ENV = "READER_OCR_DATA"
DEFAULT_OCR_DATA_DIR = Path.home() / ".cache" / "ethps" / f"tessdata-fast-{OCR_DATA_VERSION}"

#: The reader, committed with the code that builds it (pictures_wasm/build.sh prints the hash).
PICTURES_WASM = Path(__file__).resolve().parents[2] / "pictures_wasm" / "pictures.wasm"
PICTURES_WASM_SHA256 = "a55de0adb7608ae32de1e3ddca045966425cf07fcb5f38c3edcfeed89710aba3"

_TICK_S = 0.25
_turns = threading.BoundedSemaphore(limits.OCR_THREADS)

Kind = Literal["jpeg", "png", "grey"]
_KIND_BYTE = {"jpeg": 1, "png": 2, "grey": 3}
_HEADER = struct.Struct("<4sIII")
_WORD = struct.Struct("<IIIIBIIIIIH")
_MAX_DPI = 2400


@dataclass(frozen=True)
class OcrJob:
    """One thing to read: grey pixels (``width`` x ``height``, with the page's ``dpi``), or a picture
    file (JPEG or PNG; its size is known once it is read, its resolution never)."""

    kind: Kind
    data: bytes
    width: int = 0
    height: int = 0
    dpi: int = 0


def ocr_data_dir() -> Path:
    return Path(os.environ.get(OCR_DATA_ENV) or DEFAULT_OCR_DATA_DIR).expanduser()


def ocr_data_ok(folder: Path | None = None) -> bool:
    """The OCR data is there and is the pinned file."""
    path = (folder or ocr_data_dir()) / "eng.traineddata"
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest() == OCR_DATA_SHA256
    except OSError:
        return False


class _Reader:
    """The engine and compiled pictures.wasm, made once per process after its hash is checked."""

    def __init__(self, wasm: bytes) -> None:
        cfg = wasmtime.Config()
        cfg.epoch_interruption = True
        self.engine = wasmtime.Engine(cfg)
        self.module = wasmtime.Module(self.engine, wasm)
        threading.Thread(target=self._tick, daemon=True, name="ocr-epoch").start()

    def _tick(self) -> None:
        while True:
            time.sleep(_TICK_S)
            self.engine.increment_epoch()


_reader: _Reader | None = None
_reader_lock = threading.Lock()


def _load() -> _Reader | None:
    """The verified reader; None when pictures.wasm is missing, altered or does not compile."""
    global _reader
    with _reader_lock:
        if _reader is None:
            try:
                wasm = PICTURES_WASM.read_bytes()
            except OSError:
                return None
            if hashlib.sha256(wasm).hexdigest() != PICTURES_WASM_SHA256:
                log.warning("pictures.wasm does not match its pinned hash: nothing is read")
                return None
            try:
                _reader = _Reader(wasm)
            except wasmtime.WasmtimeError:
                return None
        return _reader


def available() -> bool:
    return ocr_data_ok() and _load() is not None


def job_bytes(job: OcrJob) -> bytes:
    """The job as pictures_main.cpp reads it (PIC3)."""
    grey = job.kind == "grey"
    head = b"PIC3" + bytes([_KIND_BYTE[job.kind]])
    head += struct.pack("<IIII", job.width if grey else 0, job.height if grey else 0, job.dpi, len(job.data))
    return head + job.data


def _inside(box: tuple[int, int, int, int], width: int, height: int) -> bool:
    x0, y0, x1, y1 = box
    return 0 <= x0 < x1 <= width and 0 <= y0 < y1 <= height


def parse(raw: bytes) -> OcrPage | None:
    """pictures.wasm's OUT2 answer, checked strictly; None when anything about it is wrong."""
    if len(raw) < _HEADER.size:
        return None
    magic, width, height, count = _HEADER.unpack_from(raw)
    if magic != b"OUT2" or not (0 < width and 0 < height and width * height <= limits.OCR_MAX_PIXELS):
        return None
    if count > limits.OCR_MAX_WORDS:
        return None
    at, text_bytes, last_line = _HEADER.size, 0, 0
    words: list[OcrWord] = []
    for _ in range(count):
        if len(raw) - at < _WORD.size:
            return None
        x0, y0, x1, y1, conf, line, lx0, ly0, lx1, ly1, size = _WORD.unpack_from(raw, at)
        at += _WORD.size
        text_bytes += size
        if size == 0 or text_bytes > limits.OCR_MAX_WORD_BYTES or len(raw) - at < size:
            return None
        box, line_box = (x0, y0, x1, y1), (lx0, ly0, lx1, ly1)
        if not (_inside(box, width, height) and _inside(line_box, width, height)) or conf > 100 or line < last_line:
            return None
        try:
            text = raw[at:at + size].decode("utf-8")
        except UnicodeDecodeError:
            return None
        at += size
        if any(ord(c) < 0x20 or ord(c) == 0x7F for c in text) or not text.strip():
            return None
        try:
            words.append(OcrWord(text=text, box=box, conf=conf, line=line, line_box=line_box))
        except ValidationError:
            return None
        last_line = line
    if len(raw) - at != width * height:
        return None
    return OcrPage(width=width, height=height, words=tuple(words), grey=raw[at:])


def _read_one(reader: _Reader, job: OcrJob, seconds: float) -> OcrPage | None:
    with tempfile.TemporaryDirectory(prefix="reader-ocr-") as io_dir:
        io = Path(io_dir)
        (io / "in").write_bytes(job_bytes(job))
        wasi = wasmtime.WasiConfig()
        wasi.argv = ["pictures"]
        wasi.env = []
        wasi.preopen_dir(str(ocr_data_dir().resolve()), "/tessdata", False)
        wasi.stdin_file = str(io / "in")
        wasi.stdout_file = str(io / "out")
        wasi.stderr_file = str(io / "err")
        store = wasmtime.Store(reader.engine)
        store.set_limits(memory_size=limits.OCR_MEMORY_BYTES)
        store.set_epoch_deadline(max(1, round(seconds / _TICK_S)))
        store.set_wasi(wasi)
        linker = wasmtime.Linker(reader.engine)
        linker.define_wasi()
        try:
            linker.instantiate(store, reader.module).exports(store)["_start"](store)
        except wasmtime.ExitTrap as exc:
            if exc.code != 0:
                return None
        except (wasmtime.Trap, wasmtime.WasmtimeError):
            return None
        out = io / "out"
        page = parse(out.read_bytes()) if out.exists() else None
    if page is not None and job.kind == "grey" and (page.width, page.height) != (job.width, job.height):
        return None  # it must read the pixels it was given
    return page


def read_all(jobs: list[OcrJob], seconds: float = limits.DOCUMENT_TIME_S) -> list[OcrPage | None] | None:
    """One page per job, in order (None for a job not read); None when the reader cannot run at all.
    Jobs run in parallel, at most OCR_THREADS at once in this process (each may use OCR_MEMORY_BYTES);
    jobs still waiting for a turn when ``seconds`` are up are not read."""
    reader = _load()
    if reader is None or not ocr_data_ok():
        return None
    if not jobs:
        return []
    deadline = time.monotonic() + seconds

    def one(job: OcrJob) -> OcrPage | None:
        if not _turns.acquire(timeout=max(0.0, deadline - time.monotonic())):
            return None
        try:
            left = deadline - time.monotonic()
            return _read_one(reader, job, min(limits.PAGE_TIME_S, left)) if left > 1 else None
        finally:
            _turns.release()

    with ThreadPoolExecutor(max_workers=min(limits.OCR_THREADS, len(jobs)), thread_name_prefix="ocr") as pool:
        return list(pool.map(one, jobs))
