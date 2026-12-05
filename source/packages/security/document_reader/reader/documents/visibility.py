"""What a person can see in a drawn page: ink that stands out from what is around it, in text big enough
to read.

``contrast`` compares a box's ink with its background, both measured on the page's grey pixels: the
background is the median of a 2 px ring around the box, the ink the pixels inside the box farthest from
it (the 2% most different), and the result is a WCAG contrast ratio on linear luminance (the sRGB curve
of reader/colour.py). White or near-white text on white, text under an opaque shape and text outside the
page all come out near 1. Pure Python on byte histograms: one pass over the box and its ring.
"""

from __future__ import annotations

from collections import Counter

from reader import limits
from reader.colour import _linear
from reader.documents.models import PxBox

#: Linear luminance of each grey level.
_LUMINANCE = [_linear(level / 255) for level in range(256)]
_RING_PX = 2
_INK_SHARE = 0.02


def _histogram(grey: bytes, width: int, x0: int, y0: int, x1: int, y1: int) -> Counter[int]:
    counts: Counter[int] = Counter()
    for y in range(y0, y1):
        counts.update(grey[y * width + x0:y * width + x1])
    return counts


def _median(counts: Counter[int], total: int) -> int:
    seen = 0
    for level in sorted(counts):
        seen += counts[level]
        if seen * 2 >= total:
            return level
    return 255


def contrast(grey: bytes, width: int, height: int, box: PxBox) -> float:
    """The contrast ratio (1 to 21) between the ink in ``box`` and its background."""
    x0, y0, x1, y1 = max(0, box[0]), max(0, box[1]), min(width, box[2]), min(height, box[3])
    if x0 >= x1 or y0 >= y1:
        return 1.0
    inside = _histogram(grey, width, x0, y0, x1, y1)
    rx0, ry0 = max(0, x0 - _RING_PX), max(0, y0 - _RING_PX)
    rx1, ry1 = min(width, x1 + _RING_PX), min(height, y1 + _RING_PX)
    ring = _histogram(grey, width, rx0, ry0, rx1, ry1)
    ring.subtract(inside)
    ring_total = sum(ring.values())
    background = _median(+ring, ring_total) if ring_total > 0 else 255
    total = (x1 - x0) * (y1 - y0)
    wanted, ink = max(1, round(total * _INK_SHARE)), background
    for level in sorted(inside, key=lambda v: abs(v - background), reverse=True):
        ink = level
        wanted -= inside[level]
        if wanted <= 0:
            break
    light, dark = sorted((_LUMINANCE[ink], _LUMINANCE[background]), reverse=True)
    return (light + 0.05) / (dark + 0.05)


def visible(grey: bytes, width: int, height: int, box: PxBox) -> bool:
    return contrast(grey, width, height, box) >= limits.MIN_CONTRAST


def big_enough(line_height_px: int, dpi: float | None) -> bool:
    """A text line tall enough to read: in points on a PDF page, in pixels in a picture (dpi unknown)."""
    if dpi is None:
        return line_height_px >= limits.MIN_LINE_PX
    return line_height_px * 72 / dpi >= limits.MIN_LINE_PT
