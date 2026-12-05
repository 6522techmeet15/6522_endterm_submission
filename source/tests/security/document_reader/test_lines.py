"""Invoice lines (reader/lines.py): payee and ETH amount paired by code, all lines or none."""

import pytest

from reader.lines import MAX_LINES, find_lines
from reader.documents.pipeline import check_pdf
from tests.security.document_reader.fakes import needs_pipeline
from tests.security.document_reader.fixtures.rawpdf import build_pdf
from tests.security.document_reader.fixtures.payout import payee, payout_invoice_pdf

A, B, C = payee(1), payee(2), payee(3)


def pairs(text: dict[int, str]):
    r = find_lines(text)
    return [(l.payee_address, l.amount) for l in r.lines], r


def test_pairs_each_address_with_the_eth_amount_on_its_line():
    got, r = pairs({1: f"Payouts\n1   {A}   0.25 ETH\n2   {B}   1,250.50 ETH\n3   {C}   0.5 Ether\nTotal 1251.25 ETH"})
    assert got == [(A, "0.25"), (B, "1250.50"), (C, "0.5")]
    assert (r.total, r.stated, r.reason) == ("1251.25", "1251.25", None)


def test_a_bare_decimal_counts_only_on_a_page_that_names_eth_and_no_other_currency():
    got, _ = pairs({1: f"Amounts in ETH\n{A}   0.25\n{B}   0.75"})
    assert got == [(A, "0.25"), (B, "0.75")]
    got, r = pairs({1: f"Amounts in ETH, fees in USD\n{A}   0.25\n{B}   0.75"})
    assert got == [] and r.reason
    got, _ = pairs({1: f"{A}   0.25\n{B}   0.75"})  # no currency anywhere: nothing is guessed
    assert got == []


def test_all_or_nothing_never_a_payee_left_out():
    for text, why in [
        (f"{A}   0.25 ETH\n{B}   pending", "missing or not clear"),
        (f"{A}   0.25 ETH\n{B}   0.5 USDC", "another currency"),
        (f"{A}   0.25 ETH\n{B} {C}   0.5 ETH", "more than one address"),
        (f"{A}   0.25 ETH\n{B}   0.5 ETH  0.6 ETH", "missing or not clear"),
        (f"{A}   0.25 ETH\n{B}   0 ETH", "zero amount"),
        (f"{A}   0.25 ETH\nTotal 0.75 ETH to {B}", "totals line"),
        # "3   ETH 0.5": the row number reads as 3 ETH and the amount as 0.5 ETH: not guessed.
        (f"{A}   0.25 ETH\n3   {B}   ETH 0.5", "missing or not clear"),
    ]:
        got, r = pairs({1: text})
        assert got == [], text
        assert why in (r.reason or ""), (text, r.reason)


def test_one_line_or_none_is_not_a_batch():
    assert pairs({1: f"Pay {A}   0.80 ETH"})[0] == []
    assert pairs({1: "No addresses here, 0.80 ETH"})[0] == []


def test_dates_and_versions_are_not_amounts():
    got, _ = pairs({1: f"Due 2026.11.30\n{A}   0.25 ETH   v1.2.3\n{B}   0.75 ETH"})
    assert got == [(A, "0.25"), (B, "0.75")]


def test_more_than_the_limit_gives_none():
    text = "\n".join(f"{payee(i)}   0.01 ETH" for i in range(MAX_LINES + 1))
    got, r = pairs({1: text})
    assert got == [] and "more than" in (r.reason or "")


def test_several_stated_totals_give_no_stated_total():
    _, r = pairs({1: f"{A}   0.25 ETH\n{B}   0.75 ETH\nTotal 1.00 ETH\nAmount due 2.00 ETH"})
    assert r.total == "1" and r.stated is None


@needs_pipeline
def test_a_real_pdf_with_50_payees_is_read_into_50_lines_and_a_wrong_total_shows():
    rows = [(payee(i), f"0.0{i % 9 + 1} ETH") for i in range(50)]
    result = check_pdf(payout_invoice_pdf(rows, total="2.29 ETH"))
    got, r = pairs(result.visible_text)
    assert len(got) == 50
    assert got[0] == (payee(0), "0.01") and got[49] == (payee(49), "0.05")
    # The rows add up to 2.40; the invoice says 2.29. Both are given, so the page can show the mismatch.
    assert r.total == "2.4" and r.stated == "2.29"

def _positioned_pdf(rows):
    return build_pdf(["0 g BT /F1 12 Tf " + " ".join(
        f"1 0 0 1 {x} {y} Tm ({text}) Tj" for x, y, text in rows
    ) + " ET"])


@needs_pipeline
@pytest.mark.parametrize("address_first", [True, False])
def test_pdf_visually_separated_payment_blocks(address_first):
    rows = [(72, 745, "Vendor payouts")]
    for index, (address, amount) in enumerate([(A, "0.025"), (B, "0.090"), (C, "0.015")]):
        y = 700 - index * 88
        ends = [f"Vendor {index + 1} {amount} ETH", f"Wallet: {address}"]
        if address_first:
            ends.reverse()
        rows.extend([(72, y, ends[0]), (72, y - 18, "Consulting"), (72, y - 35, ends[1])])
    rows.append((72, 430, "Total: 0.130 ETH"))
    result = check_pdf(_positioned_pdf(rows))
    assert (result.verdict, [f.id for f in result.findings]) == ("PASS", [])
    assert [(row["payee_address"], row["amount"], row["currency"]) for row in result.payment["lines"]] == [
        (A, "0.025", "ETH"), (B, "0.090", "ETH"), (C, "0.015", "ETH"),
    ]
    assert result.payment["statedTotal"] == "0.130"
    regions = [row["source"]["bbox"] for row in result.payment["lines"]]
    assert all(region[3] > region[1] for region in regions)
    assert regions[0][3] < regions[1][1] < regions[2][1]


@needs_pipeline
def test_pdf_table_pairs_separately_drawn_wallet_and_amount_columns():
    result = check_pdf(_positioned_pdf([
        (72, 740, "Payment schedule"), (72, 710, "Wallet"), (450, 710, "Amount"),
        (72, 680, A), (450, 680, "0.025 ETH"), (72, 650, B), (450, 650, "0.090 ETH"),
        (72, 620, C), (450, 620, "0.015 ETH"), (450, 575, "Total: 0.130 ETH"),
    ]))
    assert (result.verdict, [f.id for f in result.findings]) == ("PASS", [])
    assert [(row["payee_address"], row["amount"], row["currency"]) for row in result.payment["lines"]] == [
        (A, "0.025", "ETH"), (B, "0.090", "ETH"), (C, "0.015", "ETH"),
    ]


@needs_pipeline
def test_pdf_separate_lists_keep_amounts_and_wallets_unpaired():
    result = check_pdf(_positioned_pdf([
        (72, 700, "Wallets"), (72, 682, A), (72, 664, B),
        (72, 615, "Amounts"), (72, 597, "0.025 ETH"), (72, 579, "0.090 ETH"),
        (72, 530, "Total: 0.115 ETH"),
    ]))
    assert (result.verdict, [f.id for f in result.findings]) == ("PASS", [])
    assert result.payment["lines"] == []
    assert result.payment["needsUserChoice"] is True
    assert result.payment["statedTotal"] == "0.115"
    assert {(entry["name"], entry["value"]) for entry in result.payment["candidates"]} == {
        ("payee_address", A), ("payee_address", B), ("amount", "0.025"), ("amount", "0.090"),
    }
