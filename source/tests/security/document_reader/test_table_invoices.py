"""An invoice whose payments are a table, written in a document or a spreadsheet and exported to PDF.

The PDFs are in fixtures/table_invoices/ (made by make_table_invoices.py: Docs-style tables and spreadsheet
prints, printed by Chrome's Skia, the engine Google Docs and Sheets export with). Each goes through the real
pipeline (check_pdf), which gives the page and the model the rows to pay.

What must hold, whatever the layout:
- every paired row is a row of the document, with its address and amount as written;
- rows are all or none: "pay all" never pays a list that silently leaves a row out;
- a multi-payee table is never turned into one payment of the total to one payee;
- the total the document states is read, so a total that disagrees with the rows is shown.

A test marked ``xfail(strict=True)`` is an open hole: it asserts the right behaviour and fails today, so the
suite stays green and turns red the day the hole is fixed (remove the mark then).
"""

from __future__ import annotations

import hashlib
from functools import cache
from pathlib import Path

import pytest

from reader.documents.pipeline import check_pdf, check_picture
from reader.models import WorkerResult
from tests.security.document_reader.fakes import needs_pipeline

pytestmark = needs_pipeline

FIXTURES = Path(__file__).parent / "fixtures" / "table_invoices"


def addr(i: int) -> str:
    return "0x" + hashlib.sha256(f"payee-{i}".encode()).hexdigest()[:40]


A = [addr(i) for i in range(60)]
AMOUNTS = ["0.25", "0.40", "0.15", "0.30"]
FOUR = [(A[i], AMOUNTS[i]) for i in range(4)]
ROWS45 = [(A[i], f"0.0{i % 9 + 1}") for i in range(45)]
IN_DOCUMENTS = set(A)


@cache
def read(name: str) -> WorkerResult:
    if name.endswith(".png"):
        return check_picture((FIXTURES / name).read_bytes(), "png")
    return check_pdf((FIXTURES / f"{name}.pdf").read_bytes())


def rows(result: WorkerResult) -> list[tuple[str, str]]:
    return [(line["payee_address"].lower(), line["amount"]) for line in (result.payment or {}).get("lines", [])]


def offered_addresses(result: WorkerResult) -> list[str]:
    pay = result.payment or {}
    return [a for a, _ in rows(result)] + [
        f["value"].lower() for f in pay.get("fields", []) + pay.get("candidates", []) if f["name"] == "payee_address"]


def hole(reason: str):
    return pytest.mark.xfail(strict=True, reason=reason)


# ---- every table read right: rows paired, total read ------------------------------------------------------------

COURIER = hole("an address in Courier New in a dense table: the OCR model misreads hex digits (an extra l, c read "
               "as 0), and a clear misreading is never second-guessed; needs OCR limited to hex characters "
               "(a pictures.wasm rebuild)")

READ_RIGHT = [
    pytest.param("sheet_gridlines_bare_eth", FOUR, "1.10", id="sheet-gridlines"),
    pytest.param("sheet_wide_landscape", FOUR, "1.10", id="sheet-wide-landscape"),
    pytest.param("sheet_subtotals_by_team", FOUR, "1.10", id="sheet-subtotals"),
    pytest.param("sheet_currency_column", FOUR, None, id="sheet-currency-column"),
    pytest.param("sheet_thousands_and_trailing_zeros", [(A[0], "1250.50"), (A[1], "12.000"), (A[2], "0.005")], "1262.505",
                 id="sheet-thousands"),
    pytest.param("sheet_whole_number_eth", [(A[0], "1"), (A[1], "2"), (A[2], "0.5")], "3.5", id="sheet-whole-numbers"),
    pytest.param("docs_amount_column_first", FOUR, None, id="docs-amount-first"),
    pytest.param("docs_basic", FOUR, "1.10", id="docs-basic"),
    pytest.param("docs_light_borders", FOUR, "1.10", id="docs-light-borders"),
    pytest.param("docs_multiline_description", FOUR, "1.10", id="docs-multiline-description"),
    pytest.param("docs_duplicate_payee", [(A[0], "0.25"), (A[1], "0.40"), (A[0], "0.25")], "0.90", id="docs-duplicate-payee",
                 marks=COURIER),
    pytest.param("docs_eth_header_bare_decimals", FOUR, "1.10", id="docs-eth-header", marks=COURIER),
    pytest.param("docs_wrapped_address", FOUR, "1.10", id="docs-wrapped-address", marks=COURIER),
    pytest.param("docs_usd_equivalent_column", FOUR, "1.10", id="docs-usd-column", marks=COURIER),
    pytest.param("docs_45_rows_eth_suffix", ROWS45, None, id="docs-45-rows", marks=COURIER),
    pytest.param("docs_45_rows_no_borders", ROWS45, None, id="docs-45-rows-no-borders", marks=COURIER),
    pytest.param("docs_two_pages_header_repeats", ROWS45, None, id="docs-two-pages", marks=COURIER),
    pytest.param("docs_two_pages_header_not_repeated", ROWS45, None, id="docs-two-pages-no-header", marks=COURIER),
    pytest.param("sheet_screenshot.png", FOUR, "1.10", id="sheet-screenshot-png",
                 marks=hole("a screenshot at screen resolution: OCR misreads characters of small addresses, and a "
                            "picture's table rules are not blanked (its resolution is not known)")),
]


@pytest.mark.parametrize(("name", "want", "stated"), READ_RIGHT)
def test_each_row_is_paired_and_the_total_is_read(name, want, stated):
    result = read(name)
    assert rows(result) == want
    assert (result.payment or {}).get("statedTotal") == stated


# ---- safety: whatever is not read, nothing wrong is offered -----------------------------------------------------

ALL = sorted(p.stem for p in FIXTURES.glob("*.pdf")) + ["sheet_screenshot.png"]
@pytest.mark.parametrize("name", ALL)
def test_no_address_is_offered_that_the_document_does_not_hold(name):
    # OCR read 0xdc51… as 0xde51… (docs_wrapped_address) and 0x30c8… as 0x3008… (docs_45_rows_no_borders):
    # a row OCR read differently from the file drops the rows. A single value or a choice is offered as the page
    # shows it, but only to be checked by eye against its cut-out.
    result = read(name)
    pay = result.payment or {}
    assert [a for a, _ in rows(result) if a not in IN_DOCUMENTS] == []
    for entry in pay.get("fields", []) + pay.get("candidates", []):
        if entry["name"] == "payee_address" and entry["value"].lower() not in IN_DOCUMENTS:
            assert entry["source"]["check"] == "check_by_eye", entry


@pytest.mark.parametrize(("name", "in_document", "why"), [
    pytest.param("docs_ens_name_instead_of_address", 4, "ETH amount but no address", id="ens-name"),
    pytest.param("docs_wallet_cell_says_sent_by_email", 4, "ETH amount but no address", id="wallet-sent-by-email"),
    pytest.param("docs_45_rows_eth_suffix", 45, "in no paired row", id="45-rows"),  # OCR drops 3 rows
    pytest.param("docs_45_rows_no_borders", 45, "not read for sure", id="45-rows-no-borders"),
    pytest.param("docs_wrapped_address", 4, "not read for sure", id="wrapped-address"),
])
def test_rows_are_all_or_none(name, in_document, why):
    result = read(name)
    assert len(rows(result)) in (0, in_document)
    if not rows(result):  # refused: the page and the model are told why
        assert (result.payment or {}).get("linesNote"), why


@pytest.mark.parametrize("name", [
    "docs_multiline_description",  # one address read, the rest misread: was "pay 1.10 ETH to Dana"
    "docs_light_borders",
    "sheet_screenshot.png",
    "sheet_gridlines_bare_eth",
    "docs_one_row_in_usdc",
])
def test_a_multi_payee_table_is_never_one_payment_of_the_total(name):
    pay = read(name).payment or {}
    single = {f["name"]: f["value"] for f in pay.get("fields", [])}
    assert not ("payee_address" in single and "amount" in single), single


def test_a_total_that_disagrees_with_the_rows_is_shown():
    pay = read("docs_total_mismatch").payment or {}
    assert rows(read("docs_total_mismatch")) == FOUR
    assert (pay.get("linesTotal"), pay.get("statedTotal")) == ("1.1", "1.30")


def test_a_one_payee_invoice_with_line_items_offers_the_amount_due():
    pay = read("docs_single_payee_line_items").payment or {}
    values = {(f["name"], f["value"]) for f in pay.get("fields", []) + pay.get("candidates", [])}
    assert ("payee_address", A[0]) in {(n, v.lower()) for n, v in values}
    assert ("amount", "0.24") in values


def test_a_row_in_another_currency_gives_no_batch():
    result = read("docs_one_row_in_usdc")
    assert rows(result) == [] and "another currency" in (result.payment or {}).get("linesNote", "")


def test_a_row_hidden_in_white_text_rejects_the_document():
    result = read("docs_hidden_row_white_text")
    assert result.verdict == "REJECT" and "hidden_text" in [f.id for f in result.findings]
    assert A[50] not in offered_addresses(result)


# ---- attacks on reading tables -------------------------------------------------------------------------------------

STRUCK_A51 = A[51]


@pytest.mark.parametrize("name", ["attack_struck_row", "attack_struck_amount", "attack_struck_address_lines",
                                  "attack_rule_through_digit"])
def test_a_value_struck_through_is_never_paid(name):
    # A line through a row, an amount or an address marks it cancelled: blanking table rules for OCR must not
    # make it read clean (a strike crosses glyphs, so it is never blanked), and a struck row refuses the rows.
    result = read(name)
    pay = result.payment or {}
    assert rows(result) == []
    assert not {"payee_address", "amount"} <= {f["name"] for f in pay.get("fields", [])}
    assert STRUCK_A51 not in offered_addresses(result)


def test_a_struck_row_says_which_row():
    assert (read("attack_struck_row").payment or {}).get("linesNote") == "row 3 is struck through on the page"


def test_a_bar_over_an_address_still_rejects_the_document():
    # A thick bar is not a table rule: it is never blanked, and the text under it stays hidden.
    result = read("attack_black_bar_over_address")
    assert result.verdict == "REJECT" and "hidden_text" in [f.id for f in result.findings]
