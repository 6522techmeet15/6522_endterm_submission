"""Reading tables: rules blanked for OCR (rules.py), words struck through, rows read by column (columns.py) and
the second look at disputed values (reread.py). Each guard against an attack is tested on its own here; whole
invoices are in test_table_invoices.py."""

from reader.documents.columns import column_lines
from reader.documents.compare import PageText, Word
from reader.documents.reread import _wanted
from reader.documents.rules import blank_rules, struck

W, H, DPI = 400, 200, 200
A1 = "0x" + "a1" * 20
A2 = "0x" + "b2" * 20


def page(*rects: tuple[int, int, int, int]) -> bytes:
    """A white page with black rectangles (x0, y0, x1, y1)."""
    grey = bytearray(b"\xff" * (W * H))
    for x0, y0, x1, y1 in rects:
        for y in range(y0, y1):
            grey[y * W + x0:y * W + x1] = b"\x00" * (x1 - x0)
    return bytes(grey)


def dark(grey: bytes, x: int, y: int) -> bool:
    return grey[y * W + x] < 128


# ---- rules.py ------------------------------------------------------------------------------------------------------

def test_a_cell_border_is_blanked_for_ocr():
    out = blank_rules(page((20, 100, 380, 102)), W, H, DPI)
    assert not any(dark(out, x, 101) for x in range(20, 380))


def test_a_line_through_text_is_never_blanked():
    # "Glyphs" just above and below the line along its length: a strike-through, kept whole.
    glyphs = [(x, 92, x + 8, 110) for x in range(30, 370, 12)]
    out = blank_rules(page((20, 100, 380, 102), *glyphs), W, H, DPI)
    assert all(dark(out, x, 101) for x in range(20, 380))


def test_a_thick_bar_is_never_blanked():
    out = blank_rules(page((20, 90, 380, 120)), W, H, DPI)  # a bar over text, not a rule
    assert all(dark(out, x, 105) for x in range(20, 380))


def test_a_short_stroke_is_never_blanked():
    out = blank_rules(page((100, 100, 140, 102)), W, H, DPI)  # glyph-sized: a dash, a bar of a 7
    assert all(dark(out, x, 101) for x in range(100, 140))


def test_a_long_vertical_border_is_blanked_but_a_digit_sized_one_is_not():
    out = blank_rules(page((50, 10, 52, 190), (300, 90, 302, 115)), W, H, DPI)
    assert not dark(out, 51, 100)
    assert dark(out, 301, 100)


def test_struck_finds_a_line_through_the_middle_of_a_word():
    word = (40, 80, 200, 110)
    letters = [(x, 80, x + 10, 110) for x in range(40, 200, 16)]
    assert struck(page(*letters, (40, 94, 200, 96)), W, H, word)
    assert not struck(page(*letters), W, H, word)
    assert not struck(page(*letters, (40, 108, 200, 110)), W, H, word)  # an underline is not a strike


# ---- columns.py ----------------------------------------------------------------------------------------------------

def w(text: str, x0: int, y0: int, x1: int | None = None) -> Word:
    return Word(text, (x0, y0, x1 if x1 is not None else x0 + 10 * len(text), y0 + 20), agreed=True)


def table(header: list[Word], rows: list[list[Word]]) -> dict[int, PageText]:
    return {0: PageText(words=[header, *rows], hidden=[], faint=[], mismatches=[])}


HEADER = [w("#", 10, 10), w("Wallet", 40, 10), w("Amount", 500, 10), w("(ETH)", 570, 10), w("Qty", 700, 10)]


def test_each_row_takes_the_one_number_under_the_eth_header():
    got = column_lines(table(HEADER, [
        [w("1", 10, 40), w(A1, 40, 40), w("2", 520, 40), w("3", 700, 40)],
        [w("2", 10, 70), w(A2, 40, 70), w("0.5", 520, 70), w("1", 700, 70)],
    ]))
    assert got is not None
    assert [(line["payee_address"], line["amount"]) for line in got["lines"]] == [(A1, "2"), (A2, "0.5")]


def test_no_header_naming_eth_reads_no_rows():
    header = [w("Wallet", 40, 10), w("Amount", 500, 10)]
    assert column_lines(table(header, [[w(A1, 40, 40), w("2", 520, 40)], [w(A2, 40, 70), w("1", 520, 70)]])) is None


def test_another_currency_in_the_eth_column_reads_no_rows():
    assert column_lines(table(HEADER, [
        [w(A1, 40, 40), w("$800.00", 520, 40)], [w(A2, 40, 70), w("0.5", 520, 70)],
    ])) is None


def test_a_header_naming_eth_and_another_currency_over_one_column_reads_no_rows():
    header = [w("Wallet", 40, 10), w("ETH/USD", 500, 10)]
    assert column_lines(table(header, [[w(A1, 40, 40), w("2", 510, 40)], [w(A2, 40, 70), w("1", 510, 70)]])) is None


def test_two_eth_labels_on_one_header_read_no_rows():
    header = [w("Wallet", 40, 10), w("ETH", 500, 10), w("ETH", 800, 10)]
    assert column_lines(table(header, [[w(A1, 40, 40), w("2", 500, 40)], [w(A2, 40, 70), w("1", 500, 70)]])) is None


def test_two_numbers_or_none_under_the_header_read_no_rows():
    assert column_lines(table(HEADER, [
        [w(A1, 40, 40), w("2", 505, 40), w("3", 560, 40)], [w(A2, 40, 70), w("1", 520, 70)],
    ])) is None
    assert column_lines(table(HEADER, [[w(A1, 40, 40)], [w(A2, 40, 70), w("1", 520, 70)]])) is None


def test_a_dollar_column_beside_the_eth_column_is_not_the_amount():
    header = HEADER[:4] + [w("USD", 700, 10)]
    got = column_lines(table(header, [
        [w(A1, 40, 40), w("0.25", 520, 40), w("$800.00", 700, 40)],
        [w(A2, 40, 70), w("0.40", 520, 70), w("$1,280.00", 700, 70)],
    ]))
    assert got is not None and [line["amount"] for line in got["lines"]] == ["0.25", "0.40"]


# ---- reread.py -----------------------------------------------------------------------------------------------------

def disputed(text: str, file_text: str, ocr_differs: bool = True, struck_: bool = False) -> Word:
    return Word(text, (0, 0, 100, 20), disputed=True, ocr_differs=ocr_differs, struck=struck_, file_text=file_text)


def test_a_clear_other_reading_is_never_looked_at_again():
    # OCR read a valid other address, or a clean other number: evidence of what the page shows (a font drawing
    # one character for another), so it stays in dispute.
    assert _wanted(disputed("0x" + "a1" * 19 + "a7", A1)) is None
    assert _wanted(disputed("3.00", "8.00")) is None
    assert _wanted(disputed("3.00 ETH", "8.00 ETH")) is None


def test_junk_or_nothing_read_is_looked_at_again():
    assert _wanted(disputed("0x" + "a1" * 19 + "a1l", A1)) == "address"  # an extra l: not an address
    # "£" for an "f" undone gives a valid address: if it is another one than the file's, it is a clear reading.
    assert _wanted(disputed("0x" + "a1" * 19 + "£1", A1)) is None
    assert _wanted(disputed("O.90ETH", "0.90 ETH")) == "amount"
    assert _wanted(disputed(A1, A1, ocr_differs=False)) == "address"  # OCR read nothing there


def test_a_struck_value_is_never_looked_at_again():
    assert _wanted(disputed("0x" + "a1" * 19 + "a1l", A1, struck_=True)) is None


def test_a_row_naming_another_currency_outside_its_own_column_reads_no_rows():
    # A "Token" cell saying USDC beside an ETH column: that row's amount is not ETH.
    header = HEADER[:4] + [w("Token", 700, 10)]
    assert column_lines(table(header, [
        [w(A1, 40, 40), w("0.25", 520, 40), w("ETH", 700, 40)],
        [w(A2, 40, 70), w("500", 520, 70), w("USDC", 700, 70)],
    ])) is None
