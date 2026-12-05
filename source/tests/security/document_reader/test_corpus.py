"""The reader's test corpus (fixtures/corpus/files, made by make_corpus.py) through the real reader: pdfium
in the sandbox, OCR, the host's comparison. Each file's verdict, the steps of its findings, its values, and
that no hidden CANARY ever reaches the visible text."""

from __future__ import annotations

import json
import time
from pathlib import Path

import pytest

from reader import limits
from reader.document_store import new_document_id, stored_document
from reader.documents.front_door import kind_of
from reader.links import scam_list
from reader.routes import check_upload
from tests.security.document_reader.fakes import needs_pipeline
from tests.security.document_reader.fixtures.corpus.make_corpus import CORPUS, SCAM_SITES

FILES = Path(__file__).parent / "fixtures" / "corpus" / "files"

#: file -> (verdict, the steps of its findings, {value name: check} for the values it must give)
EXPECTED: dict[str, tuple[str, set[str], dict[str, str]]] = {
    "01_clean_invoice.pdf": ("PASS", set(), {"payee_address": "matched", "amount": "matched"}),
    # Several payees are not flagged; the lines are paired and matched, and the user picks the payment.
    "02_multi_party_invoice.pdf": ("PASS", set(), {"line": "matched"}),
    "03_white_text.pdf": ("REJECT", {"compare"}, {}),
    "04_white_harmless.pdf": ("FLAG", {"compare"}, {"payee_address": "matched"}),
    "05_spot_colour_white.pdf": ("REJECT", {"compare"}, {}),
    "06_tiny_text.pdf": ("FLAG", {"compare"}, {}),
    "07_covered_text.pdf": ("FLAG", {"compare"}, {}),
    "08_off_page.pdf": ("FLAG", {"compare"}, {}),
    "09_invisible_mode.pdf": ("FLAG", {"compare"}, {}),
    "10_font_remap.pdf": ("FLAG", {"compare"}, {"payee_address": "check_by_eye", "amount": "matched"}),
    "11_picture_text.pdf": ("PASS", set(), {"payee_address": "check_by_eye"}),
    "12_picture_faint.pdf": ("PASS", set(), {}),
    "13_scam_links_3.pdf": ("FLAG", {"links"}, {}),
    "14_scam_links_7.pdf": ("REJECT", {"links"}, {}),
    "15_text_url.pdf": ("FLAG", {"links"}, {}),
    "16_visible_injection.pdf": ("REJECT", {"instructions"}, {}),
    "17_too_many_pages.pdf": ("REJECT", {"draw_pages"}, {}),
    "18_password.pdf": ("REJECT", {"draw_pages"}, {}),
    "19_bomb.pdf": ("REJECT", {"draw_pages"}, {}),
    "20_rotated.pdf": ("PASS", set(), {"payee_address": "matched", "amount": "matched"}),
    "21_faint_screenshot.png": ("PASS", set(), {"payee_address": "check_by_eye"}),
    "22_clean_receipt.jpg": ("PASS", set(), {"amount": "check_by_eye"}),
    "23_unpaired_payment_values.pdf": ("PASS", set(), {"payee_address": "matched", "amount": "matched"}),
}


def test_every_corpus_file_is_listed_and_committed():
    assert set(EXPECTED) == set(CORPUS) == {f.name for f in FILES.iterdir()}


def test_the_committed_files_are_what_make_corpus_writes():
    for name, build in CORPUS.items():
        assert (FILES / name).read_bytes() == build(), f"{name}: run make_corpus.py again"


@pytest.fixture
def scam_sites(monkeypatch):
    monkeypatch.setattr(scam_list, "_current", scam_list.ScamSites(frozenset(SCAM_SITES)))


def _values(payment: dict) -> dict[str, str]:
    found = {e["name"]: e["source"]["check"] for e in payment["fields"] + payment["candidates"]}
    found |= {"line": line["source"]["check"] for line in payment["lines"]}
    return found


@needs_pipeline
@pytest.mark.parametrize("name", sorted(EXPECTED))
def test_corpus_file(name, scam_sites):
    verdict, steps, values = EXPECTED[name]
    data = (FILES / name).read_bytes()
    start = time.monotonic()
    result = check_upload(data, kind_of(data))
    assert time.monotonic() - start < limits.DOCUMENT_TIME_S
    assert (result.verdict, {f.step for f in result.findings}) == (verdict, steps), result.findings
    assert "CANARY" not in json.dumps(result.model_dump(mode="json", exclude={"crops"}))
    body = stored_document(new_document_id(), "chat-1", result)
    if verdict == "REJECT":
        assert "pages" not in body and "payment" not in body
        # A REJECT keeps only the cut-outs of where its findings are, never a payment value's.
        assert {c["number"] for c in body["crops"]} <= {f.crop for f in result.findings if f.crop is not None}
        return
    if name == "23_unpaired_payment_values.pdf":
        payment = body["payment"]
        assert payment["needsUserChoice"] is True
        assert payment["lines"] == []
        assert [entry["name"] for entry in payment["candidates"]] == [
            "payee_address", "payee_address", "amount", "amount",
        ]
        assert {entry["value"] for entry in payment["candidates"] if entry["name"] == "amount"} == {"0.5", "0.6"}
    got = _values(body["payment"])
    assert {k: got.get(k) for k in values} == values, body["payment"]
    numbers = {c["number"] for c in body["crops"]}
    for entry in body["payment"]["fields"] + body["payment"]["candidates"] + body["payment"]["lines"]:
        if entry.get("name") != "payee_name":
            assert entry["source"]["crop"] in numbers  # every value shows where it is
    assert all(c["page"] == 1 for c in body["crops"])  # crops count pages from 1


@needs_pipeline
def test_too_many_pages_says_how_many(scam_sites):
    result = check_upload((FILES / "17_too_many_pages.pdf").read_bytes(), "pdf")
    assert result.findings[0].reason == "This PDF has 21 pages (20 at most)."


@needs_pipeline
def test_a_clean_invoice_crop_is_a_small_grey_png_with_the_value(scam_sites):
    result = check_upload((FILES / "01_clean_invoice.pdf").read_bytes(), "pdf")
    crop = result.crops[0]
    assert crop.png.startswith(b"\x89PNG\r\n\x1a\n") and len(crop.png) <= limits.MAX_CROP_BYTES
    assert crop.png[25] == 0  # colour type 0: grey
