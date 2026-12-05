"""Checking a PDF or a picture: only what a person can see goes forward.

PDF: the worker draws every page and returns the text layer and links (render_client) -> OCR reads every
page in parallel -> per page, visibility and the comparison with the text layer (compare) -> the file's
links (their text is the visible words inside them) and URLs written in the visible text -> instruction,
Unicode checks on the visible text -> unless that already rejects, the injection model -> verdict.

Picture: OCR reads it (pictures.wasm decodes it; nothing else does) -> visibility (its resolution is not
known) -> no comparison (a picture has no text layer, so every value is checked by eye) -> the same
link and text checks -> verdict.

The host makes every decision; the worker and pictures.wasm only return what they drew and read.
"""

from __future__ import annotations

import time

from reader import limits
from reader.checks.injection_model import instruction_pages
from reader.checks.text import (disguised_injection_name, injection_name, split_findings, strip_invisible,
                                unicode_findings)
from reader.documents import findings, ocr
from reader.documents.compare import PageText, compare
from reader.documents.models import FileLink, FileWord, OcrPage, PageBitmap, PxBox
from reader.documents.ocr import OcrJob
from reader.documents.render_client import Drawn, draw_at
from reader.documents.reread import reread
from reader.documents.rules import blank_rules, struck
from reader.documents.values import _Crops, attach
from reader.links.check import link_findings, link_host, scam_findings
from reader.links.in_text import urls_in_words
from reader.models import Finding, LinkRef, WorkerResult
from reader.textutil import ETH_ADDRESS, is_sensitive
from reader.verdict import cap, verdict_of


def _risky(words: list[str]) -> bool:
    text = strip_invisible(" ".join(words))
    return is_sensitive(text) or injection_name(text) is not None or disguised_injection_name(text) is not None


def _union(boxes: list[PxBox]) -> PxBox | None:
    if not boxes:
        return None
    return (min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes))


def _page_findings(page: int, read: PageText) -> list[Finding]:
    found = []
    if read.hidden:
        found.append(findings.hidden_text(page, _risky(read.hidden), "compare", tuple(read.hidden_why),
                                          _union(read.hidden_boxes)))
    if read.faint:
        found.append(findings.hidden_text(page, _risky(read.faint), "visibility", box=_union(read.faint_boxes)))
    disputed = [w for line in read.words for w in line if w.disputed]
    for kind in sorted(set(read.mismatches)):
        boxes = [w.box for w in disputed if bool(ETH_ADDRESS.search(w.text)) == (kind == "address")]
        found.append(findings.check_by_eye(page, kind, _union(boxes)))  # type: ignore[arg-type]
    return found


Lines = dict[int, list[tuple[str, PxBox]]]


def _lines(read: dict[int, PageText]) -> Lines:
    """Each page's visible lines: (text, box)."""
    return {page: [(" ".join(w.text for w in line), _union([w.box for w in line])) for line in r.words if line]
            for page, r in read.items()}  # type: ignore[misc]


def _line_box(lines: Lines, page: int, hit) -> PxBox | None:  # type: ignore[no-untyped-def]
    """The box of the lines on ``page`` that ``hit``: single lines first, else the fewest neighbouring lines
    (a phrase broken across lines, up to five); None when none do."""
    page_lines = lines.get(page, [])
    for n in range(1, 6):
        boxes = [box for i in range(len(page_lines) - n + 1)
                 if hit(strip_invisible(" ".join(t for t, _ in page_lines[i:i + n])))
                 for _, box in page_lines[i:i + n]]
        if boxes:
            return _union(boxes)
    return None


def _text_findings(pages: dict[int, str], layer: dict[int, str] | None = None, lines: Lines | None = None) -> list[Finding]:
    """Instructions aimed at an AI, Unicode tricks and split addresses. The Unicode and split-address checks
    read the file's own text layer (``layer``, invisible characters kept); without one (a picture), the visible
    text."""
    lines = lines or {}
    found: list[Finding] = []
    for page, text in (layer if layer is not None else pages).items():
        found += [findings.restated(f) for f in unicode_findings(text, page)]
        found += [findings.restated(f) for f in split_findings(text, page)]
    for page, text in pages.items():
        clean = strip_invisible(text)
        if (name := injection_name(clean)) is not None:
            found.append(findings.instructions(page, _line_box(lines, page, lambda t: injection_name(t) is not None), name))
        elif disguised_injection_name(clean) is not None:
            found.append(findings.restated(Finding(id="disguised_injection", severity="reject", page=page, reason=""),
                                           _line_box(lines, page, lambda t: disguised_injection_name(t) is not None)))
    return found


def _model_findings(pages: dict[int, str], lines: Lines) -> list[Finding]:
    """The injection model's reading of the visible text, boxed on the lines of its highest window."""
    return [findings.model_instructions(page, _line_box(lines, page, lambda t, w=window: bool(t.strip()) and " ".join(t.split()) in w))
            for page, window in instruction_pages(pages, web=False).items()]


def _inside(box: PxBox, outer: PxBox) -> bool:
    cx, cy = (box[0] + box[2]) // 2, (box[1] + box[3]) // 2
    return outer[0] <= cx < outer[2] and outer[1] <= cy < outer[3]


def _links(file_links: list[FileLink], read: dict[int, PageText]) -> list[Finding]:
    """The file's link annotations, with the visible words inside each as its text; the URLs written in
    the visible text (pdfium's text-layer URLs only where they show). Then the scam list count rule."""
    words = {page: [(w.text, w.box) for line in r.words for w in line] for page, r in read.items()}
    checked: list[tuple[int, str, str | None, PxBox | None]] = []
    for link in file_links:
        shown = [t for t, box in words.get(link.page, []) if link.box and _inside(box, link.box)]
        if link.from_text and not shown:
            continue  # a URL in text nobody can see: the hidden-text check covers it
        boxes = [box for t, box in words.get(link.page, []) if link.box and _inside(box, link.box)]
        checked.append((link.page, link.url, None if link.from_text else " ".join(shown) or None,
                        link.box or _union(boxes)))
    for page, page_words in words.items():
        checked += [(u.page, u.url, None, u.box) for u in urls_in_words(page, page_words)]
    found: list[Finding] = []
    hosts: dict[str, set[int]] = {}
    for page, url, anchor, box in checked:
        for finding in link_findings(LinkRef(url=url, anchor_text=anchor, source="pdf"), page):
            if (finding.id, finding.page) not in {(f.id, f.page) for f in found}:
                found.append(finding.model_copy(update={"box": box}))
        if host := link_host(url):
            hosts.setdefault(host, set()).add(page)
    return found + scam_findings(hosts)


def _placed(f: Finding, bitmaps: dict[int, PageBitmap], crops: _Crops) -> Finding:
    """``f`` with its box kept to its page (text placed off the page has none on it) and its cut-out."""
    bitmap = bitmaps.get(f.page) if f.page is not None else None
    if f.box is None or bitmap is None:
        return f.model_copy(update={"box": None})
    box = (max(0, f.box[0]), max(0, f.box[1]), min(bitmap.width, f.box[2]), min(bitmap.height, f.box[3]))
    if box[0] >= box[2] or box[1] >= box[3]:
        return f.model_copy(update={"box": None})
    return f.model_copy(update={"box": box, "crop": crops.number(f.page, box, wide=True)})


def _result(found: list[Finding], read: dict[int, PageText], bitmaps: dict[int, PageBitmap], isolation: str,
            from_file: bool, layer: dict[int, str] | None = None) -> WorkerResult:
    pages = {page: strip_invisible(r.text) for page, r in read.items()}
    lines = _lines(read)
    found = (found + [f for page, r in read.items() for f in _page_findings(page, r)]
             + _text_findings(pages, layer, lines))
    if verdict_of(found) != "REJECT":
        found += _model_findings(pages, lines)
    if not any(t.strip() for t in pages.values()) and not any(f.id == "page_not_read" for f in found):
        found.append(findings.no_text())
    crops = _Crops(bitmaps)
    # A cut-out of where each finding is, for the user only (never the model): pixels anyone sees on the page.
    found = [_placed(f, bitmaps, crops) for f in cap(found)]
    verdict = verdict_of(found)
    hidden = sum(len(r.hidden) + len(r.faint) for r in read.values())
    if verdict == "REJECT":
        return WorkerResult(verdict=verdict, findings=found, removed={"hiddenItems": hidden}, visible_text={},
                            isolation=isolation, crops=crops.crops)  # type: ignore[arg-type]
    payment, made = attach(read, bitmaps, from_file, crops)
    return WorkerResult(verdict=verdict, findings=found, removed={"hiddenItems": hidden}, visible_text=pages,  # type: ignore[arg-type]
                        isolation=isolation, payment=payment, crops=made)  # type: ignore[arg-type]


def blocked(finding: Finding, isolation: str) -> WorkerResult:
    return WorkerResult(verdict="REJECT", findings=[finding], removed={"hiddenItems": 0}, visible_text={},
                        isolation=isolation)  # type: ignore[arg-type]


def _mark_struck(read: dict[int, PageText], bitmaps: dict[int, PageBitmap]) -> None:
    """Mark every word a line is struck through on the drawn page."""
    for page, r in read.items():
        bitmap = bitmaps.get(page)
        if bitmap is None:
            continue
        for line in r.words:
            for word in line:
                # A word of two letters or digits at least: a lone mark is not text a line can cancel.
                word.struck = (sum(c.isalnum() for c in word.text) >= 2
                               and struck(bitmap.grey, bitmap.width, bitmap.height, word.box))


def _read_pages(drawn: Drawn) -> tuple[list[OcrPage | None], list[bytes]]:
    """OCR reads each page with its table rules blanked out (reader/documents/rules.py); everything else uses
    the page as drawn. Also the pixels OCR read, per page."""
    greys = [blank_rules(p.grey, p.width, p.height, p.dpi) if p.dpi else p.grey for p in drawn.pages]
    jobs = [OcrJob("grey", g, p.width, p.height, round(p.dpi or 0)) for g, p in zip(greys, drawn.pages, strict=True)]
    return ocr.read_all(jobs) or [None] * len(jobs), greys


def check_drawn(drawn: Drawn) -> WorkerResult:
    """A drawn PDF, read and checked on the host."""
    start = time.monotonic()
    read_pages, greys = _read_pages(drawn)
    found = [findings.too_much_text()] if drawn.truncated.words or drawn.truncated.links else []
    words_by_page: dict[int, list[FileWord]] = {p.page: [] for p in drawn.pages}
    for word in drawn.words:
        words_by_page[word.page].append(word)
    read: dict[int, PageText] = {}
    for bitmap, page in zip(drawn.pages, read_pages, strict=True):
        if page is None:
            found.append(findings.page_not_read(bitmap.page))
            read[bitmap.page] = PageText(words=[], hidden=[], faint=[], mismatches=[])
            continue
        read[bitmap.page] = compare(bitmap, words_by_page[bitmap.page], list(page.words))
    bitmaps = {p.page: p for p in drawn.pages}
    _mark_struck(read, bitmaps)
    reread(read, {p.page: (g, p.width, p.height, p.dpi) for p, g in zip(drawn.pages, greys, strict=True)
                  if p.page in read}, seconds=limits.DOCUMENT_TIME_S - (time.monotonic() - start))
    layer = {page: " ".join(w.text for w in ws) for page, ws in words_by_page.items()}
    return _result(found + _links(drawn.links, read), read, bitmaps, drawn.isolation, from_file=True, layer=layer)


def check_pdf(data: bytes) -> WorkerResult:
    level, drawn = draw_at(data)
    if isinstance(drawn, Finding):
        return blocked(drawn, level)
    return check_drawn(drawn)


def check_picture(data: bytes, kind: str) -> WorkerResult:
    """A PNG or JPEG uploaded by itself: one page, read by pictures.wasm only."""
    pages = ocr.read_all([OcrJob(kind, data)], seconds=limits.PAGE_TIME_S)  # type: ignore[arg-type]
    page = pages[0] if pages else None
    if page is None:
        return WorkerResult(verdict="FLAG", findings=[findings.picture_not_read()], removed={"hiddenItems": 0},
                            visible_text={0: ""}, isolation="wasm")
    bitmap = PageBitmap(page=0, width=page.width, height=page.height, dpi=None, grey=page.grey)
    read = {0: compare(bitmap, [], list(page.words))}
    _mark_struck(read, {0: bitmap})
    reread(read, {0: (page.grey, page.width, page.height, None)})
    return _result(_links([], read), read, {0: bitmap}, "wasm", from_file=False)
