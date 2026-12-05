"""Drawing a PDF with pdfium, inside the quarantine worker (container, bwrap, or a plain subprocess when neither is available): the only code that opens
the PDF.

For each page it returns what a viewer would show, as grey pixels (zlib, base64), the words of the
PDF's text layer with their boxes on those pixels, and the document's links (link annotations, and
URLs pdfium finds written in the text). It decides nothing: the host checks every value
(reader/documents/render_client.py) and makes the verdict.

- No JavaScript runs: pypdfium2's pdfium is built without V8 or XFA (``pypdfium2.PDFIUM_INFO.flags``
  is empty for 159.0.8149.0). Forms are set up (``init_forms``) only so field appearances draw like
  in a viewer; no action, link or embedded file is ever followed or opened.
- A password-protected PDF is not opened (``encrypted``); more than ``max_pages`` pages are counted and
  not drawn (``too_many_pages``).
- Pages are drawn at ``dpi``, lowered per page until the longest side fits ``max_side`` and the page
  fits ``max_pixels``. Boxes are converted with ``FPDF_PageToDevice`` for exactly that bitmap (its size
  and the page's /Rotate), so words line up with their ink on turned pages too.
"""

from __future__ import annotations

import base64
import ctypes
import math
import zlib
from typing import Any

import pypdfium2 as pdfium
import pypdfium2.raw as raw

from reader.documents.models import FileLink, FileWord, RenderedPage, RenderResult, Truncated

_BREAK = frozenset(" \t\r\n\f\v   ￾￿")
_URL_CHARS = 2048


def _limits(job: dict[str, Any]) -> dict[str, int]:
    names = ("dpi", "max_pages", "max_side", "max_pixels", "max_words", "max_links")
    values = {name: job[name] for name in names}
    if not all(isinstance(v, int) and not isinstance(v, bool) and v > 0 for v in values.values()):
        raise ValueError("bad limits")  # error-message-ok: internal; the worker answers "unreadable"
    return values


def _scale(width_pt: float, height_pt: float, lim: dict[str, int]) -> float:
    if not (width_pt > 0 and height_pt > 0 and math.isfinite(width_pt * height_pt)):
        raise ValueError("bad page size")  # error-message-ok: internal; the worker answers "unreadable"
    scale = min(lim["dpi"] / 72, lim["max_side"] / max(width_pt, height_pt),
                math.sqrt(lim["max_pixels"] / (width_pt * height_pt)))
    return scale * 0.999  # rounding to whole pixels never goes over a cap


def _pixels(page: pdfium.PdfPage, scale: float) -> tuple[pdfium.PdfBitmap, bytes]:
    """The page as grey bytes, one per pixel. Drawn into a white BGRA bitmap in grayscale mode: pdfium
    applies blend modes (/BM) only when it composites into a bitmap with alpha, as viewers do; into a
    grey bitmap it would draw text blended away with /BM /Screen as plain black. B, G and R then hold the
    same grey, so one channel is the page (rows may be padded: ``stride``)."""
    bitmap = page.render(scale=scale, grayscale=True, force_bitmap_format=raw.FPDFBitmap_BGRA,
                         fill_color=(255, 255, 255, 255), draw_annots=True, may_draw_forms=True)
    w, h, stride = bitmap.width, bitmap.height, bitmap.stride
    data = bytes(bitmap.buffer)
    return bitmap, b"".join(data[y * stride:y * stride + w * 4:4] for y in range(h))


class _Device:
    """Page points to bitmap pixels for one drawn page (its size and /Rotate included)."""

    def __init__(self, page: pdfium.PdfPage, bitmap: pdfium.PdfBitmap) -> None:
        self._conv = bitmap.get_posconv(page)
        self._w, self._h = bitmap.width, bitmap.height

    def box(self, left: float, bottom: float, right: float, top: float) -> tuple[int, int, int, int] | None:
        """The page rectangle on the bitmap, clamped to it; None when nothing of it is there."""
        xs, ys = [], []
        for x, y in ((left, bottom), (left, top), (right, bottom), (right, top)):
            dx, dy = self._conv.to_bitmap(x, y)
            xs.append(dx)
            ys.append(dy)
        x0, x1 = max(0, min(xs)), min(self._w, max(xs))
        y0, y1 = max(0, min(ys)), min(self._h, max(ys))
        return (x0, y0, x1, y1) if x0 < x1 and y0 < y1 else None

    def raw_box(self, left: float, bottom: float, right: float, top: float) -> tuple[int, int, int, int]:
        """The page rectangle on the bitmap's grid, not clamped (it may lie off the page)."""
        pts = [self._conv.to_bitmap(x, y) for x, y in ((left, bottom), (left, top), (right, bottom), (right, top))]
        return (min(p[0] for p in pts), min(p[1] for p in pts), max(p[0] for p in pts), max(p[1] for p in pts))


def _words(textpage: pdfium.PdfTextPage, device: _Device, number: int, start: int, room: int) -> list[FileWord]:
    """The text layer's words, split at white space and at characters pdfium made up (line breaks), each
    with its characters' loose boxes and their union, on the bitmap's grid (off the page too, so the host
    can tell a word placed outside it, or one some of whose characters show and some do not)."""
    words: list[FileWord] = []
    chars: list[str] = []
    boxes: list[tuple[float, float, float, float]] = []

    def flush() -> None:
        if chars and len(words) < room:
            char_boxes = [device.raw_box(*b) for b in boxes[:500]]
            x0, y0 = min(b[0] for b in char_boxes), min(b[1] for b in char_boxes)
            x1, y1 = max(b[2] for b in char_boxes), max(b[3] for b in char_boxes)
            if x0 < x1 and y0 < y1:
                words.append(FileWord(page=number, text="".join(chars[:500]), box=(x0, y0, x1, y1),
                                      chars=char_boxes, order=start + len(words)))
        chars.clear()
        boxes.clear()

    for i in range(textpage.count_chars()):
        code = raw.FPDFText_GetUnicode(textpage, i)
        char = chr(code) if 0 < code < 0x110000 and not 0xD800 <= code < 0xE000 else ""
        if not char or char in _BREAK or raw.FPDFText_IsGenerated(textpage, i) == 1:
            flush()
            continue
        boxes.append(textpage.get_charbox(i, loose=True))
        chars.append(char)
    flush()
    return words


def _utf16(buffer: ctypes.Array, chars: int) -> str:
    return bytes(buffer)[: max(0, chars - 1) * 2].decode("utf-16-le", errors="replace")


def _annotation_links(doc: pdfium.PdfDocument, page: pdfium.PdfPage, device: _Device, number: int) -> list[FileLink]:
    links = []
    pos, link = ctypes.c_int(0), raw.FPDF_LINK()
    while raw.FPDFLink_Enumerate(page, ctypes.byref(pos), ctypes.byref(link)):
        action = raw.FPDFLink_GetAction(link)
        if action and raw.FPDFAction_GetType(action) == raw.PDFACTION_LAUNCH:
            # A Launch action runs a program or opens a file: as a file: link, the link rules reject it.
            rect = raw.FS_RECTF()
            box = device.box(rect.left, rect.bottom, rect.right, rect.top) if raw.FPDFLink_GetAnnotRect(link, rect) else None
            links.append(FileLink(page=number, url="file:launch-action", box=box, from_text=False))
            continue
        if not action or raw.FPDFAction_GetType(action) != raw.PDFACTION_URI:
            continue
        size = raw.FPDFAction_GetURIPath(doc, action, None, 0)
        if not 1 < size <= _URL_CHARS + 1:
            continue
        buffer = ctypes.create_string_buffer(size)
        raw.FPDFAction_GetURIPath(doc, action, buffer, size)
        url = buffer.raw[: size - 1].decode("latin-1").strip()
        rect = raw.FS_RECTF()
        box = device.box(rect.left, rect.bottom, rect.right, rect.top) if raw.FPDFLink_GetAnnotRect(link, rect) else None
        if url:
            links.append(FileLink(page=number, url=url, box=box, from_text=False))
    return links


def _text_links(textpage: pdfium.PdfTextPage, device: _Device, number: int) -> list[FileLink]:
    links = []
    handle = raw.FPDFLink_LoadWebLinks(textpage)
    if not handle:
        return links
    try:
        for i in range(raw.FPDFLink_CountWebLinks(handle)):
            chars = raw.FPDFLink_GetURL(handle, i, None, 0)
            if not 1 < chars <= _URL_CHARS + 1:
                continue
            buffer = (ctypes.c_ushort * chars)()
            raw.FPDFLink_GetURL(handle, i, buffer, chars)
            url = _utf16(buffer, chars).strip()
            boxes = []
            for r in range(raw.FPDFLink_CountRects(handle, i)):
                left, top, right, bottom = (ctypes.c_double() for _ in range(4))
                if raw.FPDFLink_GetRect(handle, i, r, left, top, right, bottom):
                    found = device.box(left.value, bottom.value, right.value, top.value)
                    if found:
                        boxes.append(found)
            box = (min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes),
                   max(b[3] for b in boxes)) if boxes else None
            if url:
                links.append(FileLink(page=number, url=url, box=box, from_text=True))
    finally:
        raw.FPDFLink_CloseWebLinks(handle)
    return links


def _open(path: str) -> pdfium.PdfDocument | str:
    try:
        return pdfium.PdfDocument(path)
    except pdfium.PdfiumError as exc:
        return "encrypted" if getattr(exc, "err_code", None) == raw.FPDF_ERR_PASSWORD else "unreadable"


def render(path: str, job: dict[str, Any]) -> RenderResult:
    """Draw the PDF at ``path`` within the job's limits. Raises only on a bug; the worker then answers
    ``unreadable``."""
    lim = _limits(job)
    doc = _open(path)
    if isinstance(doc, str):
        return RenderResult(status=doc)  # type: ignore[arg-type]
    try:
        count = len(doc)
        if count > lim["max_pages"]:
            return RenderResult(status="too_many_pages", page_count=count)
        if count == 0:
            return RenderResult(status="unreadable")
        doc.init_forms()
        pages, words, links = [], [], []
        truncated = Truncated()
        for number in range(count):
            page = doc[number]
            width_pt, height_pt = page.get_size()
            bitmap, grey = _pixels(page, _scale(width_pt, height_pt, lim))
            device = _Device(page, bitmap)
            pages.append(RenderedPage(page=number, width=bitmap.width, height=bitmap.height,
                                      dpi=round(72 * bitmap.width / width_pt, 3),
                                      zgrey=base64.b64encode(zlib.compress(grey, 6)).decode("ascii")))
            textpage = page.get_textpage()
            room = lim["max_words"] - len(words)
            found = _words(textpage, device, number, len(words), room + 1)
            if len(found) > room:
                found, truncated = found[:room], truncated.model_copy(update={"words": True})
            words += found
            page_links = _annotation_links(doc, page, device, number) + _text_links(textpage, device, number)
            room = lim["max_links"] - len(links)
            if len(page_links) > room:
                page_links, truncated = page_links[:room], truncated.model_copy(update={"links": True})
            links += page_links
            textpage.close()
            bitmap.close()
            page.close()
        return RenderResult(status="ok", page_count=count, pages=pages, words=words, links=links, truncated=truncated)
    finally:
        doc.close()
