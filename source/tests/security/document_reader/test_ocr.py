"""OCR (reader/documents/ocr.py): pictures.wasm reads words with their boxes from grey pixels or a JPEG or
PNG (PIC3), and the host checks its answer (OUT2) strictly before using any of it."""

from __future__ import annotations

import hashlib
import io
import struct
import threading
import time
import zlib

import pytest
import wasmtime
from PIL import Image, ImageDraw, ImageFont

from reader import limits
from reader.documents import ocr
from reader.documents.ocr import OcrJob

PAYEE = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"

needs_reader = pytest.mark.skipif(not ocr.available(), reason="needs the OCR data (./ethps setup)")


def _picture(lines: list[str], size=(1200, 260), fill=0) -> Image.Image:
    img = Image.new("L", size, 255)
    draw = ImageDraw.Draw(img)
    font = ImageFont.load_default(size=40)
    for i, line in enumerate(lines):
        draw.text((30, 30 + 90 * i), line, font=font, fill=fill)
    return img


def _encoded(img: Image.Image, fmt: str) -> bytes:
    out = io.BytesIO()
    img.save(out, fmt, **({"quality": 90} if fmt == "JPEG" else {}))
    return out.getvalue()


def _text(page) -> str:
    return " ".join(w.text for w in page.words)


# --- the sandbox it runs in -------------------------------------------------------------------------

#: Everything pictures.wasm may ask of its host: WASI preview 1 file and clock calls, no sockets. A new
#: import is a change to its sandbox: review it, then add it here.
WASI_IMPORTS = [
    "clock_time_get", "environ_get", "environ_sizes_get", "fd_close", "fd_fdstat_get", "fd_fdstat_set_flags",
    "fd_prestat_dir_name", "fd_prestat_get", "fd_read", "fd_seek", "fd_write", "path_create_directory",
    "path_filestat_get", "path_open", "path_remove_directory", "path_unlink_file", "proc_exit",
]


def test_the_committed_reader_is_the_pinned_build_and_asks_only_for_wasi_files():
    wasm = ocr.PICTURES_WASM.read_bytes()
    assert hashlib.sha256(wasm).hexdigest() == ocr.PICTURES_WASM_SHA256
    module = wasmtime.Module(wasmtime.Engine(), wasm)
    assert {i.module for i in module.imports} == {"wasi_snapshot_preview1"}
    assert sorted(i.name for i in module.imports) == WASI_IMPORTS


def test_an_altered_reader_is_never_run(tmp_path, monkeypatch):
    altered = bytearray(ocr.PICTURES_WASM.read_bytes())
    altered[-1] ^= 1
    (tmp_path / "pictures.wasm").write_bytes(bytes(altered))
    monkeypatch.setattr(ocr, "PICTURES_WASM", tmp_path / "pictures.wasm")
    monkeypatch.setattr(ocr, "_reader", None)
    assert ocr._load() is None and ocr.read_all([OcrJob("png", b"")]) is None


def test_the_job_is_written_as_the_reader_expects():
    assert ocr.job_bytes(OcrJob("grey", b"\x00\xff", 2, 1, 200)) == b"PIC3\x03" + struct.pack("<IIII", 2, 1, 200, 2) + b"\x00\xff"
    # A picture file's size is never sent: the reader learns it by decoding.
    assert ocr.job_bytes(OcrJob("png", b"abc", 9, 9)) == b"PIC3\x02" + struct.pack("<IIII", 0, 0, 0, 3) + b"abc"


# --- the real reader ---------------------------------------------------------------------------------


@needs_reader
def test_words_come_back_with_boxes_lines_and_confidence():
    img = _picture(["Invoice 1042 total 0.5 ETH", "Thank you"])
    [page] = ocr.read_all([OcrJob("png", _encoded(img, "PNG"))])
    assert (page.width, page.height) == img.size and page.grey == img.tobytes()
    by_text = {w.text: w for w in page.words}
    assert {"Invoice", "1042", "ETH", "Thank", "you"} <= by_text.keys()
    invoice, thank = by_text["Invoice"], by_text["Thank"]
    assert 20 <= invoice.box[0] <= 45 and 30 <= invoice.box[1] <= 50 and invoice.box[3] <= 90
    assert invoice.line == 0 and thank.line == 1 and thank.box[1] > invoice.box[3]
    assert invoice.line_box[0] <= invoice.box[0] and invoice.line_box[2] >= by_text["ETH"].box[2]
    assert min(w.conf for w in page.words) > 50


@needs_reader
def test_grey_pixels_and_a_jpeg_are_read_too():
    img = _picture(["Invoice 1042 total 0.5 ETH"])
    grey, jpeg = ocr.read_all([OcrJob("grey", img.tobytes(), *img.size, 200), OcrJob("jpeg", _encoded(img, "JPEG"))])
    assert grey.grey == img.tobytes() and "Invoice 1042" in _text(grey)
    assert "Invoice 1042" in _text(jpeg)


@needs_reader
def test_a_see_through_part_of_a_png_reads_as_white():
    img = _picture(["Invoice 1042", "Hidden words"]).convert("RGBA")
    alpha = Image.new("L", img.size, 255)
    ImageDraw.Draw(alpha).rectangle((0, 110, img.width, img.height), fill=0)
    img.putalpha(alpha)
    [page] = ocr.read_all([OcrJob("png", _encoded(img, "PNG"))])
    assert "Invoice" in _text(page) and "Hidden" not in _text(page)
    assert min(page.grey[img.width * 120:]) == 255


@needs_reader
def test_the_wrong_kind_a_bomb_and_a_lying_size_are_not_read():
    img = _picture(["Invoice"])
    header = struct.pack(">IIBBBBB", 50_000, 50_000, 8, 0, 0, 0, 0)  # 2.5 billion pixels claimed

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    bomb = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(bytes(100_000))) + chunk(b"IEND", b"")
    jobs = [OcrJob("png", _encoded(img, "JPEG")), OcrJob("png", bomb), OcrJob("grey", img.tobytes(), img.width, img.height + 1)]
    assert ocr.read_all(jobs) == [None, None, None]


@needs_reader
def test_the_reader_stops_at_its_memory_cap_and_deadline(monkeypatch):
    job = OcrJob("png", _encoded(_picture(["Invoice 1042"]), "PNG"))
    assert ocr.read_all([job])[0] is not None
    monkeypatch.setattr(limits, "OCR_MEMORY_BYTES", 8 * 1024 * 1024)
    assert ocr.read_all([job]) == [None]
    monkeypatch.setattr(limits, "OCR_MEMORY_BYTES", 1024 * 1024 * 1024)
    monkeypatch.setattr(limits, "PAGE_TIME_S", 0.25)  # one epoch tick: a full page of text takes longer
    page = _picture([f"Line {i} of a long invoice page" for i in range(30)], size=(1700, 2800))
    assert ocr.read_all([OcrJob("grey", page.tobytes(), *page.size, 200)]) == [None]


@needs_reader
def test_a_grey_answer_of_another_size_is_not_used(monkeypatch):
    img = _picture(["Invoice"])
    real = ocr.parse
    monkeypatch.setattr(ocr, "parse", lambda raw: (p := real(raw)) and ocr.OcrPage(p.width - 1, p.height, p.words, p.grey))
    assert ocr.read_all([OcrJob("grey", img.tobytes(), *img.size)]) == [None]


# --- taking turns ----------------------------------------------------------------------------------


def _fake_reader(monkeypatch, read_one):
    monkeypatch.setattr(ocr, "_load", lambda: object())
    monkeypatch.setattr(ocr, "ocr_data_ok", lambda folder=None: True)
    monkeypatch.setattr(ocr, "_read_one", read_one)


def test_pages_are_read_in_parallel_but_never_more_than_the_limit_at_once(monkeypatch):
    lock, running, most = threading.Lock(), [0], [0]

    def read_one(reader, job, seconds):
        with lock:
            running[0] += 1
            most[0] = max(most[0], running[0])
        time.sleep(0.1)
        with lock:
            running[0] -= 1
        return job.data

    _fake_reader(monkeypatch, read_one)
    monkeypatch.setattr(limits, "OCR_THREADS", 3)
    monkeypatch.setattr(ocr, "_turns", threading.BoundedSemaphore(3))
    results: list = []
    jobs = [OcrJob("grey", bytes([i])) for i in range(4)]
    threads = [threading.Thread(target=lambda: results.append(ocr.read_all(jobs))) for _ in range(3)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert most[0] == 3
    assert results == [[bytes([i]) for i in range(4)]] * 3  # in order, whoever finished first


def test_pages_still_waiting_when_the_time_is_up_are_not_read(monkeypatch):
    _fake_reader(monkeypatch, lambda reader, job, seconds: pytest.fail("must not run"))
    monkeypatch.setattr(ocr, "_turns", threading.BoundedSemaphore(1))
    ocr._turns.acquire()
    try:
        assert ocr.read_all([OcrJob("grey", b""), OcrJob("grey", b"")], seconds=0.05) == [None, None]
    finally:
        ocr._turns.release()


# --- the answer is checked strictly --------------------------------------------------------------


def _word(text: bytes = b"hi", box=(0, 0, 2, 1), conf=90, line=0, line_box=(0, 0, 2, 1)) -> bytes:
    return struct.pack("<IIIIBIIIIIH", *box, conf, line, *line_box, len(text)) + text


def _out(words: list[bytes], width=2, height=1, count: int | None = None, grey: bytes | None = None) -> bytes:
    head = b"OUT2" + struct.pack("<III", width, height, len(words) if count is None else count)
    return head + b"".join(words) + (bytes(width * height) if grey is None else grey)


def test_a_good_answer_is_parsed():
    page = ocr.parse(_out([_word(), _word(b"yo", line=1)], grey=b"\x00\xff"))
    assert (page.width, page.height, page.grey) == (2, 1, b"\x00\xff")
    assert [(w.text, w.box, w.conf, w.line, w.line_box) for w in page.words] == [
        ("hi", (0, 0, 2, 1), 90, 0, (0, 0, 2, 1)), ("yo", (0, 0, 2, 1), 90, 1, (0, 0, 2, 1))]


@pytest.mark.parametrize("raw", [
    b"", b"OUT2", b"OUT1" + _out([])[4:],  # bad magic
    _out([], width=0), _out([], width=6000, height=6000, grey=b""),  # no pixels, too many pixels
    _out([_word(box=(0, 0, 3, 1))]),  # word box outside the picture
    _out([_word(box=(1, 0, 1, 1))]),  # empty word box
    _out([_word(line_box=(0, 0, 2, 2))]),  # line box outside
    _out([_word(conf=101)]),
    _out([_word(line=1), _word(line=0)]),  # lines out of order
    _out([_word(b"\xff\xfe")]),  # not UTF-8
    _out([_word(b"a\x00")]), _out([_word(b" ")]), _out([_word(b"")]),
    _out([_word()], count=2),  # says two words, holds one
    _out([_word()], grey=b"\x00"), _out([_word()], grey=b"\x00" * 3),  # one grey byte short / too many
    _out([], count=limits.OCR_MAX_WORDS + 1),
])
def test_an_answer_that_is_not_exactly_right_is_not_used(raw):
    assert ocr.parse(raw) is None


def test_too_much_word_text_is_not_used(monkeypatch):
    monkeypatch.setattr(limits, "OCR_MAX_WORD_BYTES", 3)
    assert ocr.parse(_out([_word(b"hi")])) is not None
    assert ocr.parse(_out([_word(b"hi"), _word(b"yo")])) is None
