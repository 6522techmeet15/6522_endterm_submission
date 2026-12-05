"""A second look at payment values OCR could not confirm: each one cut out of the page OCR read, scaled up and
read again on its own, all of a page's in one strip (one more OCR run per page).

A value OCR read as junk, or read nothing at all over, often reads right alone: table cells crowd it, and a
monospace face trips OCR in a long line. When the second reading is exactly the file's text (OCR's classic
slips undone, as in compare.py), the value is confirmed; anything else leaves it as it was, in dispute.

What it never does, so it opens no way around the comparison:
- read anything but pixels: the cut-out is the drawn page (with only its table rules blanked, rules.py);
- accept a near match: the second reading must be the file's value itself;
- second-guess a clear first reading: a value OCR first read as another well-formed number or another valid
  address is evidence of what the page shows (a font drawing 3 where the file says 8), so it stays in dispute;
- look at a word struck through (it is cancelled) or more than ``MAX_PER_DOCUMENT`` words (the rest stay in
  dispute, and rows holding them are refused).
"""

from __future__ import annotations

import re

from reader import limits
from reader.documents import ocr
from reader.documents.compare import PageText, Word, _as_read, _norm, _same_value, _value_kind
from reader.documents.ocr import OcrJob
from reader.textutil import ETH_ADDRESS

MAX_PER_DOCUMENT = 120
_PAD, _GAP, _MARGIN = 4, 24, 16  # around each cut-out, between them, at the strip's edge (pixels, after scaling)
_SCALE = 2
_MAX_STRIP_SIDE = 4000
_CLEAN_NUMBER = re.compile(r"\d[\d,]*(?:\.\d+)?|\.\d+")


def _clear_first_reading(word: Word, kind: str) -> bool:
    """OCR's first reading was itself a well-formed value (only another one than the file's)."""
    if not word.ocr_differs:
        return False
    read = _as_read(word.text)
    if kind == "address":
        return bool(ETH_ADDRESS.fullmatch(read))
    return bool(_CLEAN_NUMBER.fullmatch(read)) or bool(re.fullmatch(r"(?:\d[\d,]*(?:\.\d+)?)\s*(?:ETH|Ether)", word.text, re.I))


def _wanted(word: Word) -> str | None:
    """The kind of value to look at again, or None."""
    if not word.disputed or word.struck or word.file_text is None:
        return None
    kind = _value_kind(word.file_text)
    if kind is None or _clear_first_reading(word, kind):
        return None
    return kind


def _scaled(grey: bytes, width: int, box: tuple[int, int, int, int]) -> tuple[list[bytes], int]:
    """The cut-out with its strokes a pixel bolder (thin monospace digits read better), scaled up."""
    x0, y0, x1, y1 = box
    rows = []
    previous = grey[y0 * width + x0:y0 * width + x1]
    for y in range(y0, y1):
        row = grey[y * width + x0:y * width + x1]
        bold = bytes(min(row[x], row[x - 1] if x else 255, previous[x]) for x in range(len(row)))
        previous = row
        wide = bytes(b for b in bold for _ in range(_SCALE))
        rows += [wide] * _SCALE
    return rows, (x1 - x0) * _SCALE


def _strip(grey: bytes, width: int, height: int, boxes: list[tuple[int, int, int, int]]):
    """One picture of the cut-outs, one under another; each one's band of rows in it."""
    pieces = []
    for x0, y0, x1, y1 in boxes:
        box = (max(0, x0 - _PAD), max(0, y0 - _PAD), min(width, x1 + _PAD), min(height, y1 + _PAD))
        pieces.append(_scaled(grey, width, box))
    strip_w = min(_MAX_STRIP_SIDE, max(w for _, w in pieces) + 2 * _MARGIN)
    rows: list[bytes] = [b"\xff" * strip_w] * _MARGIN
    bands = []
    for piece, w in pieces:
        top = len(rows)
        for row in piece:
            row = row[:strip_w - 2 * _MARGIN]
            rows.append(b"\xff" * _MARGIN + row + b"\xff" * (strip_w - _MARGIN - len(row)))
        bands.append((top, len(rows)))
        rows += [b"\xff" * strip_w] * _GAP
    return b"".join(rows), strip_w, len(rows), bands


def reread(read: dict[int, PageText], greys: dict[int, tuple[bytes, int, int, float | None]],
           seconds: float = limits.PAGE_TIME_S) -> None:
    """Confirm, in place, the disputed values a second reading shows to be the file's. ``greys``: per page,
    the pixels OCR read (with rules blanked), width, height and dpi. ``seconds``: what is left of the
    document's time; with too little, nothing is looked at again (the values stay in dispute)."""
    if seconds <= 1:
        return
    jobs, slots = [], []
    left = MAX_PER_DOCUMENT
    for page, r in sorted(read.items()):
        if page not in greys or left <= 0:
            continue
        grey, width, height, dpi = greys[page]
        words = [(w, k) for line in r.words for w in line if (k := _wanted(w))][:left]
        if not words:
            continue
        # Several strips when one would be too tall.
        batch: list[tuple[Word, str]] = []
        tall = _MARGIN
        for item in words + [None]:  # type: ignore[list-item]
            if item is not None:
                h = (item[0].box[3] - item[0].box[1] + 2 * _PAD) * _SCALE + _GAP
                if tall + h <= _MAX_STRIP_SIDE:
                    batch.append(item)
                    tall += h
                    continue
            if batch:
                pixels, w, h_total, bands = _strip(grey, width, height, [w.box for w, _ in batch])
                jobs.append(OcrJob("grey", pixels, w, h_total, round((dpi or 0) * _SCALE)))
                slots.append((page, batch, bands))
            batch, tall = ([item], _MARGIN + (item[0].box[3] - item[0].box[1] + 2 * _PAD) * _SCALE + _GAP) if item else ([], _MARGIN)
        left -= len(words)
    if not jobs:
        return
    results = ocr.read_all(jobs, seconds=min(seconds, limits.PAGE_TIME_S)) or [None] * len(jobs)
    for (page, batch, bands), result in zip(slots, results, strict=True):
        if result is None:
            continue
        for (word, _kind), (top, bottom) in zip(batch, bands, strict=True):
            seen = [o for o in result.words if top <= (o.box[1] + o.box[3]) // 2 < bottom]
            seen.sort(key=lambda o: (o.line, o.box[0]))
            reading = " ".join(o.text for o in seen)
            if seen and _same_value(_norm(word.file_text or ""), _as_read(reading)):
                _confirm(read[page], word)


def _confirm(r: PageText, word: Word) -> None:
    kind = _value_kind(word.file_text or "")
    word.text, word.agreed, word.disputed, word.ocr_differs = word.file_text or word.text, True, False, False
    if kind in r.mismatches:
        r.mismatches.remove(kind)
