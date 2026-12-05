"""Shared data models of the quarantined document reader (documents/models.py has the document checks' own)."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from reader.documents.models import Crop

Box = tuple[float, float, float, float]


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Span(_Model):
    """Visible text of a web page, in reading order."""

    page: int
    text: str
    order: int


class Finding(_Model):
    id: str
    severity: Literal["reject", "flag"]
    page: int | None  # 0-based
    # One short line: what is wrong, and the page when there is one. Never document text.
    reason: str
    # Which check found it (reader/documents/findings.py; "links" for link checks): logs and tests only,
    # never shown to the user.
    step: str | None = None
    # Where on the page (pixels of the drawn page) and the number of its cut-out, when known.
    box: tuple[int, int, int, int] | None = None
    crop: int | None = None


class LinkRef(_Model):
    url: str
    anchor_text: str | None
    source: Literal["pdf", "web", "typed"]


HiddenSource = Literal["element", "attribute", "meta", "json_ld", "comment"]


class ProbeResult(_Model):
    """A web page as the HTML parser saw it (reader/web/probe.py)."""

    spans: list[Span]
    links: list[LinkRef]
    web_hidden: list[str]
    # Where each web_hidden item came from (same length, same order). "element" is
    # text in a hidden element (CSS, hidden / aria-hidden, noscript, ...); the
    # others are markup that is never rendered as page text.
    web_hidden_sources: list[HiddenSource] = []
    web_unverifiable: bool
    # Why the page's visibility could not be checked as a whole (shown to the user; fixed wording).
    web_unverifiable_reasons: list[str] = []
    # Visible text that a style rule the parser cannot evaluate exactly may hide.
    web_unchecked: str = ""
    # The page's own address (after redirects), for telling its own links from others.
    web_base_url: str | None = None
    # Some links or hidden items were not stored (cap). Every item is still checked when collected.
    truncated: bool = False

    @model_validator(mode="after")
    def _sources_match_items(self) -> "ProbeResult":
        if len(self.web_hidden_sources) != len(self.web_hidden):
            raise ValueError("web_hidden_sources must match web_hidden")
        return self


class WorkerResult(_Model):
    verdict: Literal["PASS", "FLAG", "REJECT"]
    findings: list[Finding]
    # {"hiddenItems": n}: text that was there but nobody can see, never read.
    removed: dict[str, int]
    visible_text: dict[int, str]
    # Where the document was opened: "container" or "bwrap" (a PDF drawn by the sandboxed worker), "subprocess"
    # (a PDF drawn by the worker as a plain child process, when neither is available), "wasm" (a picture read
    # by pictures.wasm, or a typed link parsed in the WebAssembly sandbox).
    isolation: Literal["container", "bwrap", "wasm", "subprocess"]
    # A typed link that redirected: the URL finally fetched (host-side reputation).
    final_url: str | None = None
    # A document's payment values (reader/documents/values.py) and the cut-outs they point to; None and
    # none for a REJECT and for web pages.
    payment: dict | None = None
    crops: list[Crop] = Field(default_factory=list)


class Source(_Model):
    page: int
    bbox: Box
    # reader/documents/values.py sets it, with ``check`` and ``crop``, once the value's word is found.
    method: Literal["file_and_picture", "picture_only"] = "file_and_picture"


ShortStr = Annotated[str, Field(max_length=64)]


class InvoiceLine(_Model):
    """One payment line: an address and an ETH amount paired by code."""

    payee_address: ShortStr
    amount: ShortStr
    currency: Literal["ETH"] = "ETH"
    source: Source
