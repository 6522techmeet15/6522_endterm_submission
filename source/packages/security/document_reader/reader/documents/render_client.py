"""Drawing a PDF, host side: run the render job in the quarantine worker (reader/sandbox.py), then check
its answer before anything uses it.

The worker opened untrusted bytes, so its line is validated (RenderResult), every page's pixel count is
checked against the limits before its pixels are inflated, inflating stops one byte past the size the
page claims, and the result must be exactly that size. Link boxes are clamped to their page; word boxes
are kept as the worker placed them (a word off the page is hidden, reader/documents/compare.py) and
dropped when empty. Anything wrong blocks the document.
"""

from __future__ import annotations

import base64
import binascii
import zlib
from dataclasses import dataclass

from pydantic import ValidationError

from reader import limits, sandbox
from reader.documents import findings
from reader.documents.models import FileLink, FileWord, PageBitmap, RenderResult, Truncated
from reader.models import Finding
from reader.sandbox_exec import Level, _parse


def render_job() -> dict[str, int | str]:
    """The limits the worker draws within (all from reader/limits.py)."""
    return {"kind": "pdf", "dpi": limits.RENDER_DPI, "max_pages": limits.MAX_PAGES, "max_side": limits.MAX_SIDE_PX,
            "max_pixels": limits.MAX_PAGE_PIXELS, "max_words": limits.MAX_FILE_WORDS, "max_links": limits.MAX_LINKS}


@dataclass(frozen=True)
class Drawn:
    pages: list[PageBitmap]
    words: list[FileWord]
    links: list[FileLink]
    truncated: Truncated
    isolation: Level


def _inflate(zgrey: str, size: int) -> bytes | None:
    try:
        packed = base64.b64decode(zgrey, validate=True)
        grey = zlib.decompressobj().decompress(packed, size + 1)
    except (binascii.Error, ValueError, zlib.error):
        return None
    return grey if len(grey) == size else None


def _clamp(box: tuple[int, int, int, int] | None, page: PageBitmap) -> tuple[int, int, int, int] | None:
    if box is None:
        return None
    x0, y0, x1, y1 = max(0, box[0]), max(0, box[1]), min(page.width, box[2]), min(page.height, box[3])
    return (x0, y0, x1, y1) if x0 < x1 and y0 < y1 else None


def checked(result: RenderResult, isolation: Level) -> Drawn | Finding:
    """The worker's answer as pages to read, or the finding that blocks the document."""
    if result.status == "encrypted":
        return findings.encrypted()
    if result.status == "too_many_pages":
        return findings.too_many_pages(result.page_count)
    if result.status != "ok" or not result.pages or result.page_count != len(result.pages):
        return findings.not_opened()
    pages = []
    for page in result.pages:
        if (page.width * page.height > limits.MAX_PAGE_PIXELS
                or max(page.width, page.height) > limits.MAX_SIDE_PX):
            return findings.not_opened()
        grey = _inflate(page.zgrey, page.width * page.height)
        if grey is None:
            return findings.not_opened()
        pages.append(PageBitmap(page=page.page, width=page.width, height=page.height, dpi=page.dpi, grey=grey))
    words = [w for w in result.words if w.box[0] < w.box[2] and w.box[1] < w.box[3]]
    links = [link.model_copy(update={"box": _clamp(link.box, pages[link.page])}) for link in result.links]
    return Drawn(pages=pages, words=words, links=links, truncated=result.truncated, isolation=isolation)


def draw_at(data: bytes) -> tuple[Level, Drawn | Finding]:
    """Draw the PDF ``data`` in the worker: the level it ran at, and the pages or the Finding (a block)
    when it cannot be drawn safely."""
    level, status, stdout = sandbox.run_worker(render_job(), data)
    if status != "ok":
        return level, findings.not_opened()
    try:
        result = _parse(stdout)
    except (ValueError, ValidationError):
        return level, findings.not_opened()
    return level, checked(result, level)


def draw(data: bytes) -> Drawn | Finding:
    """Draw the PDF ``data`` in the worker. A Finding (a block) when it cannot be drawn safely."""
    return draw_at(data)[1]
