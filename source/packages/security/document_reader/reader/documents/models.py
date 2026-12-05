"""Data shapes of the document checks: what the worker draws (RenderResult), what OCR reads (OcrWord), and
what the host keeps (PageBitmap, Crop). Boxes are whole pixels of their page's bitmap, (x0, y0, x1, y1)
from the top-left corner, x0 < x1 and y0 < y1.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from reader.limits import MAX_FILE_WORDS, MAX_LINKS, MAX_PAGES

PxBox = tuple[int, int, int, int]
_Count = Annotated[int, Field(ge=0)]


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


def _ordered(box: PxBox) -> bool:
    return box[0] < box[2] and box[1] < box[3]


# ---- the worker's answer (one JSON line; untrusted until validated) ---------------------------------


class RenderedPage(_Model):
    page: _Count
    width: Annotated[int, Field(gt=0)]
    height: Annotated[int, Field(gt=0)]
    dpi: Annotated[float, Field(gt=0, le=2400)]
    # The page's grey pixels (1 byte each, rows without padding), zlib-compressed, base64.
    zgrey: str


class FileWord(_Model):
    """A word of the PDF's text layer, where pdfium places it on the drawn page: its box and each
    character's (same length as ``text``)."""

    page: _Count
    text: Annotated[str, Field(min_length=1, max_length=500)]
    box: PxBox
    chars: list[PxBox] = Field(default_factory=list, max_length=500)
    order: _Count

    @model_validator(mode="after")
    def _one_box_per_character(self) -> FileWord:
        if self.chars and len(self.chars) != len(self.text):
            # error-message-ok: internal validation of the render worker response
            raise ValueError("chars must match text")
        return self


class FileLink(_Model):
    """A link of the PDF: a link annotation (with its box), or a URL pdfium found written in the text."""

    page: _Count
    url: Annotated[str, Field(min_length=1, max_length=2048)]
    box: PxBox | None
    from_text: bool


class Truncated(_Model):
    words: bool = False
    links: bool = False


class RenderResult(_Model):
    kind: Literal["render"] = "render"
    status: Literal["ok", "encrypted", "too_many_pages", "unreadable"]
    page_count: _Count = 0
    pages: list[RenderedPage] = Field(default_factory=list, max_length=MAX_PAGES)
    words: list[FileWord] = Field(default_factory=list, max_length=MAX_FILE_WORDS)
    links: list[FileLink] = Field(default_factory=list, max_length=MAX_LINKS)
    truncated: Truncated = Truncated()

    @model_validator(mode="after")
    def _consistent(self) -> RenderResult:
        if self.status != "ok" and (self.pages or self.words or self.links):
            # error-message-ok: internal validation of the render worker response
            raise ValueError("only a drawn document has pages")
        numbers = [p.page for p in self.pages]
        if numbers != list(range(len(numbers))):
            # error-message-ok: internal validation of the render worker response
            raise ValueError("pages must be 0, 1, 2, ...")
        if any(w.page >= len(numbers) for w in self.words) or any(k.page >= len(numbers) for k in self.links):
            # error-message-ok: internal validation of the render worker response
            raise ValueError("a word or link on a page that was not drawn")
        return self


# ---- what OCR reads (pictures.wasm OUT2, parsed strictly by reader/documents/ocr.py) ----------------


class OcrWord(_Model):
    text: Annotated[str, Field(min_length=1)]
    box: PxBox
    conf: Annotated[int, Field(ge=0, le=100)]
    line: _Count
    line_box: PxBox

    @model_validator(mode="after")
    def _boxes(self) -> OcrWord:
        if not (_ordered(self.box) and _ordered(self.line_box)):
            # error-message-ok: internal validation of OCR output
            raise ValueError("empty word or line box")
        return self


@dataclass(frozen=True)
class OcrPage:
    """One page or picture as OCR read it: its words and the grey pixels it read them from."""

    width: int
    height: int
    words: tuple[OcrWord, ...]
    grey: bytes


# ---- what the host works with --------------------------------------------------------------------


@dataclass(frozen=True)
class PageBitmap:
    """A drawn page: grey pixels (1 byte each, row-major, no padding). ``dpi`` is None for a picture
    uploaded by itself (its resolution is not known)."""

    page: int
    width: int
    height: int
    dpi: float | None
    grey: bytes


class Crop(_Model):
    """A cut-out of a page around a payment value, outlined, as a grey PNG. ``page`` is 1-based."""

    number: Annotated[int, Field(ge=1)]
    page: Annotated[int, Field(ge=1)]
    box: PxBox
    png: bytes
