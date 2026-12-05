"""Drawing PDFs with pdfium (reader/documents/render_worker.py, in the worker) and checking what comes back
(reader/documents/render_client.py, on the host). The sandboxed tests run the real worker under bwrap."""

from __future__ import annotations

import base64
import io
import time
import zlib

import pytest
from reportlab.lib.pdfencrypt import StandardEncryption
from reportlab.pdfgen import canvas

from reader import limits, sandbox
from reader.documents import render_client
from reader.documents.models import RenderedPage, RenderResult
from reader.documents.render_client import Drawn, checked, draw, render_job
from reader.documents.render_worker import render
from tests.security.document_reader.fixtures.rawpdf import _pdf, _Writer, build_pdf

needs_bwrap = pytest.mark.skipif(not sandbox._bwrap_available(), reason="needs bubblewrap")


@pytest.fixture
def bwrap(monkeypatch):
    monkeypatch.setenv("READER_ISOLATION", "bwrap")
    sandbox._level_cache.clear()
    yield
    sandbox._level_cache.clear()


def _invoice(*lines: str, pages: int = 1, link: str | None = None) -> bytes:
    out = io.BytesIO()
    c = canvas.Canvas(out, pagesize=(612, 792))
    for _ in range(pages):
        c.setFont("Helvetica", 14)
        for i, line in enumerate(lines):
            c.drawString(72, 700 - 24 * i, line)
        if link:
            c.drawString(72, 500, "Pay here")
            c.linkURL(link, (72, 495, 200, 515))
        c.showPage()
    c.save()
    return out.getvalue()


def _ink(drawn: Drawn, word) -> int:
    page = drawn.pages[word.page]
    x0, y0, x1, y1 = word.box
    return min(page.grey[y * page.width + x] for y in range(y0, y1) for x in range(x0, x1))


def _local(data: bytes, tmp_path) -> Drawn:
    """The worker's render() in this process, checked like the sandboxed answer."""
    path = tmp_path / "in.pdf"
    path.write_bytes(data)
    return checked(render(str(path), render_job()), "bwrap")


# --- in this process (measured by coverage) -----------------------------------------------------------


def test_a_page_is_drawn_with_its_words_on_their_ink(tmp_path):
    drawn = _local(_invoice("Invoice 1042", "Pay 0.5 ETH"), tmp_path)
    assert [(p.width, p.height) for p in drawn.pages] == [(1699, 2198)] and round(drawn.pages[0].dpi) == 200
    assert [w.text for w in drawn.words] == ["Invoice", "1042", "Pay", "0.5", "ETH"]
    assert [w.order for w in drawn.words] == list(range(5))
    assert all(_ink(drawn, w) < 60 for w in drawn.words)
    assert len(drawn.pages[0].grey) == 1699 * 2198


def test_words_on_a_turned_page_line_up_with_their_ink(tmp_path):
    pdf = build_pdf(["BT /F1 14 Tf 72 300 Td (Rotated words) Tj ET"], media_box=(0, 0, 792, 612), rotate=90)
    drawn = _local(pdf, tmp_path)
    assert (drawn.pages[0].width, drawn.pages[0].height) == (1699, 2198)
    [rotated, words] = drawn.words
    assert rotated.box[3] - rotated.box[1] > rotated.box[2] - rotated.box[0]  # read top to bottom
    assert _ink(drawn, rotated) < 60 and _ink(drawn, words) < 60


def test_a_word_off_the_page_keeps_its_place_outside_it(tmp_path):
    drawn = _local(build_pdf(["BT /F1 14 Tf -500 700 Td (Outside) Tj ET BT /F1 14 Tf 72 700 Td (Inside) Tj ET"]), tmp_path)
    outside, inside = drawn.words
    assert outside.box[2] <= 0 and inside.box[0] > 0


def test_both_kinds_of_link_are_found_and_never_followed(tmp_path):
    drawn = _local(_invoice("See https://written.example/pay for details", link="https://annotated.example/x"), tmp_path)
    by_url = {link.url: link for link in drawn.links}
    assert set(by_url) == {"https://annotated.example/x", "https://written.example/pay"}
    annotated, written = by_url["https://annotated.example/x"], by_url["https://written.example/pay"]
    assert not annotated.from_text and written.from_text
    assert annotated.box[0] < 72 * 200 / 72 + 5 and written.box is not None


def test_a_password_pdf_is_not_opened(tmp_path):
    out = io.BytesIO()
    c = canvas.Canvas(out, encrypt=StandardEncryption("user", "owner"))
    c.drawString(72, 700, "secret")
    c.save()
    found = _local(out.getvalue(), tmp_path)
    assert (found.id, found.step, found.reason) == ("encrypted", "draw_pages", "This PDF is password-protected.")


def test_too_many_pages_are_counted_and_not_drawn(tmp_path, monkeypatch):
    found = _local(_invoice("Page", pages=21), tmp_path)
    assert (found.id, found.severity, found.step) == ("too_many_pages", "reject", "draw_pages")
    assert found.reason == "This PDF has 21 pages (20 at most)."


def test_a_huge_page_is_drawn_smaller_to_fit_the_limits(tmp_path):
    drawn = _local(build_pdf(["BT /F1 400 Tf 100 7000 Td (Huge) Tj ET"], media_box=(0, 0, 14400, 14400)), tmp_path)
    page = drawn.pages[0]
    assert max(page.width, page.height) <= limits.MAX_SIDE_PX and page.width * page.height <= limits.MAX_PAGE_PIXELS
    assert page.dpi < 20 and _ink(drawn, drawn.words[0]) < 60


@pytest.mark.parametrize("data", [b"", b"%PDF-1.7\nnot really", b"\x89PNG\r\n\x1a\n"])
def test_what_pdfium_cannot_open_blocks(tmp_path, data):
    assert _local(data, tmp_path).id == "not_opened"


def test_word_and_link_caps_are_kept_and_said(tmp_path):
    path = tmp_path / "in.pdf"
    path.write_bytes(_invoice("one two https://b.example/ four", link="https://a.example/"))
    result = render(str(path), {**render_job(), "max_words": 2, "max_links": 1})
    assert len(result.words) == 2 and len(result.links) == 1
    assert result.truncated.words and result.truncated.links


def test_a_job_with_bad_limits_is_refused(tmp_path):
    with pytest.raises(ValueError):
        render(str(tmp_path / "none.pdf"), {**render_job(), "dpi": True})


# --- the host checks the answer -------------------------------------------------------------------------


def _answer(width=4, height=2, grey: bytes | None = None, **page) -> RenderResult:
    data = bytes(width * height) if grey is None else grey
    zgrey = base64.b64encode(zlib.compress(data)).decode()
    return RenderResult(status="ok", page_count=1, pages=[RenderedPage(
        page=0, width=width, height=height, dpi=200.0, zgrey=page.get("zgrey", zgrey))])


@pytest.mark.parametrize("answer", [
    _answer(grey=bytes(7)),  # one byte short
    _answer(grey=bytes(9)),  # one byte too many
    _answer(zgrey="not base64!"),
    _answer(zgrey=base64.b64encode(b"not zlib").decode()),
    _answer(width=5000, height=1),  # wider than any page may be
    _answer(width=3999, height=3999, grey=b""),  # more pixels than a page may have
    RenderResult(status="unreadable"),
    RenderResult(status="ok", page_count=2, pages=[]),
])
def test_an_answer_that_is_not_right_blocks(answer):
    assert checked(answer, "bwrap").id == "not_opened"


def test_a_page_bomb_is_never_inflated_past_its_size():
    bomb = base64.b64encode(zlib.compress(bytes(50_000_000))).decode()
    start = time.monotonic()
    assert render_client._inflate(bomb, 8) is None and time.monotonic() - start < 1


def test_the_answer_must_hold_its_pages_in_order():
    with pytest.raises(ValueError):
        RenderResult.model_validate({"status": "ok", "page_count": 1, "pages": [
            {"page": 1, "width": 1, "height": 1, "dpi": 72, "zgrey": ""}]})
    with pytest.raises(ValueError):
        RenderResult.model_validate({"status": "encrypted", "pages": [
            {"page": 0, "width": 1, "height": 1, "dpi": 72, "zgrey": ""}]})


def test_link_boxes_are_clamped_and_empty_word_boxes_dropped():
    answer = RenderResult.model_validate({**_answer().model_dump(),
        "words": [{"page": 0, "text": "a", "box": (1, 1, 1, 2), "order": 0}],
        "links": [{"page": 0, "url": "https://x.example/", "box": (-5, -5, 2, 9), "from_text": False}]})
    drawn = checked(answer, "bwrap")
    assert drawn.words == [] and drawn.links[0].box == (0, 0, 2, 2)


def test_without_a_sandbox_the_pdf_is_drawn_in_a_plain_subprocess(monkeypatch):
    monkeypatch.setenv("READER_ISOLATION", "subprocess")
    sandbox._level_cache.clear()
    try:
        drawn = draw(_invoice("Invoice 1042", "Pay 0.5 ETH"))
    finally:
        sandbox._level_cache.clear()
    assert isinstance(drawn, Drawn) and drawn.isolation == "subprocess"
    assert "1042" in " ".join(w.text for w in drawn.words)


# --- the real worker, under bwrap ---------------------------------------------------------------------


@needs_bwrap
def test_the_worker_draws_a_pdf_under_bwrap(bwrap):
    drawn = draw(_invoice("Invoice 1042", "Pay 0.5 ETH", link="https://annotated.example/x"))
    assert isinstance(drawn, Drawn) and drawn.isolation == "bwrap"
    assert [w.text for w in drawn.words][:2] == ["Invoice", "1042"] and _ink(drawn, drawn.words[0]) < 60
    assert [link.url for link in drawn.links] == ["https://annotated.example/x"]


@needs_bwrap
def test_a_turned_page_lines_up_under_bwrap(bwrap):
    drawn = draw(build_pdf(["BT /F1 14 Tf 72 300 Td (Rotated) Tj ET"], media_box=(0, 0, 792, 612), rotate=90))
    assert _ink(drawn, drawn.words[0]) < 60


@needs_bwrap
def test_password_and_page_count_under_bwrap(bwrap):
    out = io.BytesIO()
    c = canvas.Canvas(out, encrypt=StandardEncryption("user", "owner"))
    c.drawString(72, 700, "secret")
    c.save()
    assert draw(out.getvalue()).id == "encrypted"
    assert draw(_invoice("Page", pages=21)).reason == "This PDF has 21 pages (20 at most)."


def _bomb_pdf(raw_bytes: int) -> bytes:
    """One page whose content stream inflates to ``raw_bytes`` of spaces."""
    packer, chunk = zlib.compressobj(9), b" " * (1 << 20)
    packed = b"".join(packer.compress(chunk) for _ in range(raw_bytes >> 20)) + packer.flush()
    w = _Writer()
    catalog, pages = w.reserve(), w.reserve()
    content = w.add(w.stream(packed, {"Filter": "/FlateDecode"}))
    page = w.add(_pdf({"Type": "/Page", "Parent": f"{pages} 0 R", "MediaBox": [0, 0, 612, 792],
                       "Contents": f"{content} 0 R"}))
    w.set(pages, _pdf({"Type": "/Pages", "Kids": [f"{page} 0 R"], "Count": 1}))
    w.set(catalog, _pdf({"Type": "/Catalog", "Pages": f"{pages} 0 R"}))
    return w.output(catalog)


@needs_bwrap
def test_a_deflate_bomb_stays_within_the_limits(bwrap):
    pdf = _bomb_pdf(2 << 30)  # 2 GiB of content from about 2 MB
    assert len(pdf) < limits.MAX_INPUT_BYTES
    start = time.monotonic()
    found = draw(pdf)
    assert time.monotonic() - start < sandbox.TIMEOUT_S + 5
    # Either pdfium gives up on the stream (an empty page) or the worker hits its memory cap (a block):
    # never more than the limits allow.
    assert isinstance(found, Drawn) and found.words == [] or found.id == "not_opened"
