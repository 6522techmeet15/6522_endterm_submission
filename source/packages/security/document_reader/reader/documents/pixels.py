"""Cut-outs of a drawn page for the user to compare a payment value with: the value's box with a margin,
an outline around the value, made smaller to fit, written as a grey PNG by the host itself (the host never
decodes a picture: these are pixels pdfium or pictures.wasm returned, already checked)."""

from __future__ import annotations

import math
import struct
import zlib

from reader import limits
from reader.documents.models import PageBitmap, PxBox

_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


def _chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


def png_bytes(grey: bytes, width: int, height: int) -> bytes:
    """A grey PNG (8 bits per pixel) of ``grey``, rows of ``width`` bytes."""
    rows = b"".join(b"\x00" + grey[y * width:(y + 1) * width] for y in range(height))
    header = struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0)
    return _PNG_SIGNATURE + _chunk(b"IHDR", header) + _chunk(b"IDAT", zlib.compress(rows, 9)) + _chunk(b"IEND", b"")


def _cut(page: PageBitmap, box: PxBox) -> bytes:
    x0, y0, x1, y1 = box
    return b"".join(page.grey[y * page.width + x0:y * page.width + x1] for y in range(y0, y1))


def _outline(grey: bytearray, width: int, height: int, box: PxBox, t: int = limits.CROP_OUTLINE_PX) -> None:
    """A black frame ``t`` pixels wide just outside ``box`` (clamped to the image)."""
    x0, y0 = max(0, box[0] - t), max(0, box[1] - t)
    x1, y1 = min(width, box[2] + t), min(height, box[3] + t)
    for y in range(y0, y1):
        row = y * width
        if y < box[1] or y >= box[3]:
            grey[row + x0:row + x1] = bytes(x1 - x0)
        else:
            grey[row + x0:row + max(x0, box[0])] = bytes(max(0, box[0] - x0))
            grey[row + min(x1, box[2]):row + x1] = bytes(max(0, x1 - box[2]))


def _smaller(grey: bytes, width: int, height: int, factor: int) -> tuple[bytes, int, int]:
    """Each ``factor`` x ``factor`` block averaged into one pixel (text stays readable, unlike sampling)."""
    w, h = max(1, width // factor), max(1, height // factor)
    out = bytearray(w * h)
    area = factor * factor
    for y in range(h):
        rows = [grey[(y * factor + dy) * width:(y * factor + dy) * width + w * factor] for dy in range(factor)]
        for x in range(w):
            out[y * w + x] = sum(sum(r[x * factor:(x + 1) * factor]) for r in rows) // area
    return bytes(out), w, h


def crop_png(page: PageBitmap, value_box: PxBox, wide: bool = False) -> tuple[PxBox, bytes] | None:
    """(the cut-out's box on the page, its PNG) around ``value_box``; None when it would not fit the size
    limit even made smaller, or the box is not on the page. ``wide``: a finding's cut-out (more margin, thicker frame)."""
    m = limits.FINDING_MARGIN_PX if wide else limits.CROP_MARGIN_PX
    vx0, vy0 = max(0, value_box[0]), max(0, value_box[1])
    vx1, vy1 = min(page.width, value_box[2]), min(page.height, value_box[3])
    if vx0 >= vx1 or vy0 >= vy1:
        return None
    box = (max(0, vx0 - m), max(0, vy0 - m), min(page.width, vx1 + m), min(page.height, vy1 + m))
    width, height = box[2] - box[0], box[3] - box[1]
    grey = bytearray(_cut(page, box))
    _outline(grey, width, height, (vx0 - box[0], vy0 - box[1], vx1 - box[0], vy1 - box[1]),
             limits.FINDING_OUTLINE_PX if wide else limits.CROP_OUTLINE_PX)
    factor = max(1, math.ceil(max(width / limits.CROP_MAX_WIDTH, height / limits.CROP_MAX_HEIGHT)))
    small, w, h = _smaller(bytes(grey), width, height, factor) if factor > 1 else (bytes(grey), width, height)
    png = png_bytes(small, w, h)
    return (box, png) if len(png) <= limits.MAX_CROP_BYTES else None
