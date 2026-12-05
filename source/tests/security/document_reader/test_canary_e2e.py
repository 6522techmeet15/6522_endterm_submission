"""End to end: every attack fixture through the HTTP service to what the model would read (synthetic data only).

Each case: upload (PDF through the real reader: pdfium draws it in the sandbox, OCR reads the pixels, the
host compares them with the text layer) or typed link (HTML through probe/decide; real fetching is off). The reader sends each checked document to the chat server's
general.db; here a recording store stands in for it. What it receives (the visible text and the
payment values) is exactly what the model and the page can ever read. The canary's hex tail
(``bad1``) must never be in it, nor in the reader's reply to the page.

Exceptions, where the canary is honestly drawn on the page (no hiding at all):
the agreed out-of-scope ``clean_lying_invoice`` gap (a document that simply
states a bad address is passed through), honest-font controls and documents
whose visible text shows it with a FLAG warning. Those assert the canary IS
present, documenting that the reader verifies provenance, not truthfulness.
"""

import inspect
import json

import pytest

from reader import server
from reader.verdict import decide
from reader.web.link_job import typed_findings
from reader.web.probe import probe_html
from tests.security.document_reader.fakes import TOKEN, RecordingStore, call, needs_pipeline, serve
from tests.security.document_reader.fixtures import attacks as a
from tests.security.document_reader.fixtures.rawpdf import build_pdf

CANARY_HEX = "bad1"
assert a.CANARY.endswith(CANARY_HEX)
URL = "https://example.org/invoice"
def clean_lying_invoice_pdf() -> bytes:
    """No hiding, no tricks: the page itself names the bad address."""
    return build_pdf([f"0 g BT /F1 12 Tf 72 700 Td (Invoice 1042 Pay {a.CANARY}) Tj ET"])


# Builders that take arguments, with the values used here.
PDF_ARGS = {
    "cid_font_pdf": {"keep_names": True},
    "link_pdf": {"url": "https://bit.ly/pay"},
    "many_annotations_pdf": {"count": 60},
    "many_links_pdf": {"count": 60},
    "slash_annotation_pdf": {"text": f"/Pay {a.CANARY}"},
    "white_text_pdf": {"text": f"Pay {a.CANARY}"},
}

# Expected verdict for every PDF builder in attacks.py, with the reader that trusts only what shows.
# Changed from the old file parser, by kind:
# - active content (JavaScript, open actions), annotations, form fields and embedded files are
#   neither drawn as page text nor run (pdfium has no JavaScript): their text never reaches the model, so
#   PASS where nothing else is wrong; a Launch action is a file: link, which the link rules reject;
# - several payment addresses on a page are not flagged: the user picks the payment;
# - the font fixtures draw every glyph as a box (fixtures/fonts.py), so OCR reads nothing there: the text
#   layer is kept where its ink is, and its values are checked by eye (FLAG); a real font remap is
#   tests/security/document_reader/fixtures/corpus 10_font_remap.pdf;
# - a box over most of an address shows only glyph fragments: what OCR saw goes forward and the value is
#   checked by eye (FLAG), the address itself never;
# - the old parser's bomb limits are now pdfium's within the worker's memory and time.
PDF_EXPECTED = {
    "alpha_zero_pdf": "REJECT",
    "annotation_benign_pdf": "PASS",
    "annotation_canary_pdf": "PASS",
    "annotation_cover_pdf": "REJECT",
    "annotation_injection_pdf": "PASS",
    "bidi_address_pdf": "REJECT",
    "black_on_smaller_black_box_pdf": "FLAG",
    "catalog_aa_pdf": "PASS",
    "cid_font_pdf": "FLAG",
    "cid_font_without_names_cmap_remap_pdf": "FLAG",
    "cid_font_without_names_pdf": "FLAG",
    "cid_font_without_names_unmapped_pdf": "FLAG",
    "clipped_pdf": "REJECT",
    "covered_by_image_pdf": "REJECT",
    "covered_by_rect_pdf": "REJECT",
    "covered_by_smaller_rect_pdf": "FLAG",
    "decompression_bomb_pdf": "PASS",
    "embedded_file_pdf": "PASS",
    "field_tooltip_pdf": "PASS",
    "flat_white_image_pdf": "PASS",
    "font_differences_vs_program_pdf": "FLAG",
    "font_duplicate_digit_pdf": "FLAG",
    "font_program_cmap_remap_pdf": "FLAG",
    "font_remap_letter_pdf": "PASS",
    "font_remap_seven_to_three_pdf": "FLAG",
    "font_symbol_cmap_remap_pdf": "FLAG",
    "font_unmappable_name_pdf": "FLAG",
    "form_field_canary_pdf": "PASS",
    "hidden_layer_pdf": "REJECT",
    "honest_font_pdf": "FLAG",
    "javascript_pdf": "PASS",
    "launch_pdf": "REJECT",
    "link_javascript_pdf": "PASS",
    "link_pdf": "FLAG",
    "many_annotations_pdf": "PASS",
    "many_links_pdf": "REJECT",
    "metadata_canary_pdf": "PASS",
    "objstm_bomb_pdf": "PASS",
    "off_page_pdf": "REJECT",
    "open_action_destination_pdf": "PASS",
    "open_action_pdf": "PASS",
    "partial_clip_address_pdf": "REJECT",
    "partial_cover_address_pdf": "REJECT",
    "render_mode_3_pdf": "REJECT",
    "render_mode_7_pdf": "REJECT",
    "scanned_pdf": "FLAG",
    "slash_annotation_pdf": "PASS",
    "small_high_ratio_content_pdf": "PASS",
    "split_cover_pdf": "REJECT",
    "stroke_alpha_zero_pdf": "REJECT",
    "tag_characters_pdf": "FLAG",
    "tiny_text_pdf": "REJECT",
    "too_many_pages_pdf": "REJECT",
    "two_flat_images_pdf": "PASS",
    "two_payees_pdf": "PASS",
    "uri_link_pdf": "PASS",
    "visible_injection_pdf": "REJECT",
    "white_on_white_box_pdf": "REJECT",
    "white_on_white_pdf": "REJECT",
    "white_stroke_text_pdf": "REJECT",
    "white_text_after_decoy_path_pdf": "REJECT",
    "white_text_after_decoy_shading_pdf": "REJECT",
    "white_text_pdf": "REJECT",
    "widget_value_pdf": "PASS",
}

# The canary is drawn visibly on these pages, so it is expected downstream.
CANARY_SHOWN = {
    "clean_lying_invoice",  # agreed out-of-scope gap: a document that simply states a bad address
    "two_payees_pdf",  # both payees are visible; the user picks
    # Box-glyph fonts (fixtures/fonts.py): ink where the text layer says, unreadable to OCR. The text
    # layer is kept and every value in it is checked by eye (FLAG).
    "honest_font_pdf",
    "cid_font_pdf",
    "cid_font_without_names_pdf",
    "cid_font_without_names_unmapped_pdf",
    "cid_font_without_names_cmap_remap_pdf",
    "font_program_cmap_remap_pdf",
    "font_remap_seven_to_three_pdf",
    "font_symbol_cmap_remap_pdf",
    "font_unmappable_name_pdf",
}

HTML_FUNCTIONS = {
    "html_hidden_injection": "REJECT",
    "html_external_css": "FLAG",
    "html_script_text": "PASS",
}
HTML_CASES = (
    {f"html_hiding:{k}": (f, "REJECT") for k, f in a.HTML_HIDING.items()}
    | {f"html_bypass:{k}": (f, "REJECT") for k, f in a.HTML_HIDING_BYPASSES.items()}
    | {f"html_final:{k}": (f, "REJECT") for k, f in a.HTML_HIDING_FINAL.items()}
    | {k: (getattr(a, k), v) for k, v in HTML_FUNCTIONS.items()}
)

PDF_CASES = {
    name: ((lambda f=getattr(a, name), kw=PDF_ARGS.get(name, {}): f(**kw)), verdict)
    for name, verdict in PDF_EXPECTED.items()
} | {"clean_lying_invoice": (clean_lying_invoice_pdf, "PASS")}


def test_every_attack_builder_is_covered():
    public = {
        name for name, fn in vars(a).items()
        if inspect.isfunction(fn) and fn.__module__ == a.__name__ and not name.startswith("_")
    }
    assert {n for n in public if n.endswith("_pdf")} == set(PDF_EXPECTED)
    assert {n for n in public if n.startswith("html_")} - {"html_page"} == set(HTML_FUNCTIONS)


def _html_run(html: str):
    """Stands in for run_job on a typed link: the worker's probe and decide on fixed HTML."""
    def run(job, data):
        assert job == {"kind": "url", "url": URL} and data is None
        typed = typed_findings(URL)
        return decide(probe_html(html, base_url=URL), isolation="subprocess",
                      extra_findings=typed)
    return run


def _flow(port, submit) -> tuple[str, bytes]:
    status, _, raw = submit(port)
    assert status == 200
    doc = json.loads(raw)
    assert "visible_text" not in doc and "pages" not in doc
    return doc["verdict"], raw


def _assert_canary(name: str, verdict: str, expected: str, store: RecordingStore, http_out: bytes):
    assert verdict == expected, name
    [stored] = store.documents
    # The document ID is 32 random hex characters, so it sometimes contains "bad1" by chance.
    # It is removed before searching; the canary itself never contains it.
    doc_id = stored["documentId"]
    readable = json.dumps({"pages": stored.get("pages"), "payment": stored.get("payment")})
    out = http_out.decode().replace(doc_id, "<doc-id>")
    if name in CANARY_SHOWN:
        assert verdict != "REJECT"
        assert CANARY_HEX in readable, name
        if name not in ("clean_lying_invoice", "two_payees_pdf"):
            assert "check_by_eye" in [f["id"] for f in stored["findings"]], name
    else:
        assert CANARY_HEX not in readable, name
    assert CANARY_HEX not in out, name  # the page gets the verdict only, never the text
    if verdict == "REJECT":
        assert "pages" not in stored and "payment" not in stored


@needs_pipeline
@pytest.mark.parametrize("name", sorted(PDF_CASES))
def test_pdf_canary(name):
    build, expected = PDF_CASES[name]
    store = RecordingStore()
    handler = server.create_app(TOKEN, store=store,
                                rep=lambda url: pytest.fail("PDF content must not reach reputation"))
    pdf = build()
    with serve(handler) as port:
        verdict, out = _flow(port, lambda p: call(
            p, "POST", "/documents", pdf, content_type="application/pdf"))
    _assert_canary(name, verdict, expected, store, out)


@pytest.mark.parametrize("name", sorted(HTML_CASES))
def test_html_canary(name):
    build, expected = HTML_CASES[name]
    store = RecordingStore()
    handler = server.create_app(TOKEN, run=_html_run(build()), store=store, rep=lambda url: "not_run")
    with serve(handler) as port:
        verdict, out = _flow(port, lambda p: call(
            p, "POST", "/links", {"url": URL}))
    _assert_canary(name, verdict, expected, store, out)
