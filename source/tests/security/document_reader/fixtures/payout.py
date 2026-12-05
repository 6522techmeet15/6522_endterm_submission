"""Payout invoices: one payee address and one ETH amount per row (tests and the demo PDFs)."""

from tests.security.document_reader.fixtures.rawpdf import build_pdf

ROWS_PER_PAGE = 30


def payee(i: int) -> str:
    """A distinct, valid all-lowercase test address for row ``i`` (no checksum to get wrong)."""
    return f"0x{0xB000 + i:040x}"


def payout_invoice_pdf(rows: list[tuple[str, str]], *, eth_header: bool = False, total: str | None = None) -> bytes:
    """Rows as ``(address, amount text)``; one text line per row, 30 rows per page."""
    pages: list[str] = []
    lines = ["Payout invoice 2041", "Amounts in ETH" if eth_header else "Payee payouts", "#   Payee   Amount"]
    lines += [f"{i + 1}   {address}   {amount}" for i, (address, amount) in enumerate(rows)]
    if total is not None:
        lines.append(f"Total   {total}")
    for start in range(0, len(lines), ROWS_PER_PAGE + 3):
        chunk = lines[start : start + ROWS_PER_PAGE + 3]
        ops = " ".join(f"72 {740 - 20 * k} Td ({text}) Tj -72 {-(740 - 20 * k)} Td" for k, text in enumerate(chunk))
        pages.append(f"0 g BT /F1 10 Tf {ops} ET")
    return build_pdf(pages)
