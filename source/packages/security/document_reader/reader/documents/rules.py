"""Straight lines on a drawn page: the rules of a table, taken out of the copy OCR reads, and lines struck
through text, which mark it as cancelled.

OCR reads a table badly when its cell borders run close to the text (a bold total row comes out as junk), so
the page OCR reads has those borders blanked out. Only OCR's copy changes: visibility, hidden-text checks and
cut-outs keep using the page as drawn, and blanking can only make OCR read less ink than shows, never more.

A line is blanked only when it is a cell edge, not something a person reads:
- long (``RULE_MIN_IN``) and thin (``RULE_MAX_THICK_IN``): not a glyph stroke, not a bar over text;
- with no ink beside it along its length (``CLEAR_MAX``): a line struck through text has glyphs just above
  and below it, so it is never blanked, and neither is a stroke drawn against a digit.

``struck`` finds lines through the middle of a word's box: a word struck through is shown as cancelled, so a
row holding one is never paid (reader/documents/values.py).
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from reader.documents.models import PxBox

_DARK = bytes(1 if v < 128 else 0 for v in range(256))
RULE_MIN_IN = (0.4, 0.3)  # horizontal, vertical: shortest rule, in inches
RULE_MAX_THICK_IN = 0.035  # thickest rule (about 2.5 points), in inches
CLEAR_GAP_IN = 0.015  # how far beside a rule must be free of ink, in inches
CLEAR_MAX = 0.03  # at most this share of a rule's length may have ink beside it
#: A strike: a run of ink through the middle of a word at least this many times the word's height long.
STRIKE_MIN_HEIGHTS = 1.2
_STRIKE_BAND = (0.3, 0.75)
STRIKE_MIN_PX = 8  # a word shorter than this is a speck, not text  # the part of a word's height a strike runs through (from its top)


@dataclass(frozen=True)
class _Band:
    """Consecutive rows (or columns) holding one straight run: ``lo``..``hi`` across, ``start``..``end`` along."""
    lo: int
    hi: int
    start: int
    end: int


def _bits(row: bytes) -> int:
    return int.from_bytes(row.translate(_DARK), "big") if row else 0


def _bands(lines: list[bytes], min_len: int, max_thick: int) -> list[_Band]:
    """Straight runs at least ``min_len`` long in each of ``lines`` (rows, or columns), joined across
    neighbouring lines where they overlap; only those at most ``max_thick`` lines thick."""
    run = re.compile(rb"\x01{%d,}" % min_len)
    open_: list[_Band] = []
    done: list[_Band] = []
    for i, line in enumerate(lines):
        runs = [(m.start(), m.end()) for m in run.finditer(line.translate(_DARK))]
        still: list[_Band] = []
        for band in open_:
            hit = next((r for r in runs if min(r[1], band.end) - max(r[0], band.start) > (band.end - band.start) // 2), None)
            if hit is None:
                done.append(band)
                continue
            runs.remove(hit)
            still.append(_Band(band.lo, i, min(band.start, hit[0]), max(band.end, hit[1])))
        still += [_Band(i, i, a, b) for a, b in runs]
        open_ = still
    done += open_
    return [b for b in done if b.hi - b.lo + 1 <= max_thick]


def _clear_beside(lines: list[bytes], band: _Band, gap: int, skip: list[tuple[int, int]]) -> list[int] | None:
    """The positions along ``band`` with ink within ``gap`` lines beside it (either side), leaving out ``skip``
    (where crossing rules meet it); None when they are more than CLEAR_MAX of its length."""
    near = [i for i in (*range(band.lo - gap, band.lo), *range(band.hi + 1, band.hi + 1 + gap)) if 0 <= i < len(lines)]
    ink = 0
    for i in near:
        ink |= _bits(lines[i][band.start:band.end])
    length = band.end - band.start
    touching = [p for p in range(length) if ink >> (length - 1 - p) & 1
                and not any(a <= band.start + p < b for a, b in skip)]
    if len(touching) > CLEAR_MAX * length:
        return None
    return [band.start + p for p in touching]


def blank_rules(grey: bytes, width: int, height: int, dpi: float) -> bytes:
    """``grey`` with its table rules blanked: the copy OCR reads."""
    rows = [grey[y * width:(y + 1) * width] for y in range(height)]
    cols = [grey[x::width] for x in range(width)]
    thick = max(3, round(RULE_MAX_THICK_IN * dpi))
    gap = max(2, round(CLEAR_GAP_IN * dpi))
    across = _bands(rows, max(8, round(RULE_MIN_IN[0] * dpi)), thick)
    down = _bands(cols, max(8, round(RULE_MIN_IN[1] * dpi)), thick)
    out = bytearray(grey)
    pad = 1
    for band in across:
        keep = _clear_beside(rows, band, gap + pad, [(b.lo - gap - pad, b.hi + gap + pad + 1) for b in down])
        if keep is None:
            continue
        kept = set(keep)
        for y in range(max(0, band.lo - pad), min(height, band.hi + pad + 1)):
            for x in range(band.start, band.end):
                if x not in kept:
                    out[y * width + x] = 255
    for band in down:
        keep = _clear_beside(cols, band, gap + pad, [(b.lo - gap - pad, b.hi + gap + pad + 1) for b in across])
        if keep is None:
            continue
        kept = set(keep)
        for x in range(max(0, band.lo - pad), min(width, band.hi + pad + 1)):
            for y in range(band.start, band.end):
                if y not in kept:
                    out[y * width + x] = 255
    return bytes(out)


def struck(grey: bytes, width: int, height: int, box: PxBox) -> bool:
    """Whether a line runs through the middle of the word in ``box``: a run of ink across it, in the middle
    band of its height, longer than glyphs are wide (letters have gaps between them; a strike does not)."""
    x0, y0, x1, y1 = max(0, box[0]), max(0, box[1]), min(width, box[2]), min(height, box[3])
    h = y1 - y0
    if h < STRIKE_MIN_PX or x1 <= x0:
        return False
    need = max(4, round(STRIKE_MIN_HEIGHTS * h))
    if x1 - x0 < need:
        return False
    run = re.compile(rb"\x01{%d,}" % need)
    top, bottom = y0 + round(_STRIKE_BAND[0] * h), y0 + round(_STRIKE_BAND[1] * h)
    return any(run.search(grey[y * width + x0:y * width + x1].translate(_DARK)) for y in range(top, bottom + 1))
