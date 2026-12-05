"""One page: OCR words compared with the PDF's text layer (reader/documents/compare.py). Synthetic pages:
ink is a black stripe in each box a test puts ink in, so no OCR runs here."""

from __future__ import annotations

from reader.documents.compare import compare
from reader.documents.models import FileWord, OcrWord, PageBitmap

W, H = 400, 200
ADDRESS = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"  # EIP-55 checksummed
LOWER = "0x000000000000000000000000000000000000bad1"


def _page(*inked, dpi: float | None = 200.0) -> PageBitmap:
    grey = bytearray([255]) * (W * H)
    for x0, y0, x1, y1 in inked:
        for y in range(y0, y1):
            for x in range(x0, x1, 3):  # stripes: ink and gaps like glyphs
                grey[y * W + x] = 0
    return PageBitmap(page=0, width=W, height=H, dpi=dpi, grey=bytes(grey))


def _file(text: str, box, order: int = 0, chars=None) -> FileWord:
    if chars is None:
        step = (box[2] - box[0]) / len(text)
        chars = [(round(box[0] + i * step), box[1], round(box[0] + (i + 1) * step), box[3]) for i in range(len(text))]
    return FileWord(page=0, text=text, box=box, chars=chars, order=order)


def _ocr(text: str, box, line: int = 0, line_box=None) -> OcrWord:
    return OcrWord(text=text, box=box, conf=90, line=line, line_box=line_box or (0, box[1], W, box[3]))


A = (10, 10, 60, 30)
B = (70, 10, 360, 30)


def test_agreeing_words_keep_the_files_characters():
    read = compare(_page(A), [_file("Invoice", A)], [_ocr("lnvoice", A)])
    assert read.text == "Invoice" and read.words[0][0].agreed and read.mismatches == []


def test_a_word_ocr_reads_differently_keeps_what_shows():
    read = compare(_page(A), [_file("Invoice", A)], [_ocr("Receipt", A)])
    assert read.text == "Receipt" and not read.words[0][0].agreed


def test_a_value_that_reads_differently_is_checked_by_eye_and_what_shows_goes_forward():
    read = compare(_page(A), [_file("3", A)], [_ocr("7", A)])
    assert (read.text, read.mismatches) == ("7", ["amount"])


def test_ocrs_o_for_zero_slip_in_an_address_still_agrees():
    read = compare(_page(B), [_file(LOWER, B)], [_ocr("Ox" + LOWER[2:].replace("0", "O", 3), B)])
    assert read.text == LOWER and read.mismatches == []


def test_ocrs_at_sign_or_o_for_zero_slip_in_an_amount_still_agrees():
    # A bold monospace zero (Payout Invoice 2041) that Tesseract reads as "@".
    for seen in ("@.25", "O.25", "o.25"):
        read = compare(_page(A), [_file("0.25", A)], [_ocr(seen, A)])
        assert (read.text, read.mismatches) == ("0.25", []) and read.words[0][0].agreed


def test_an_amount_with_another_digit_or_no_digit_is_still_checked_by_eye():
    for file_text, seen in (("1.75", "178"), ("0.25", "@.26"), ("0.25", "8.25"), ("0", "@")):
        read = compare(_page(A), [_file(file_text, A)], [_ocr(seen, A)])
        assert read.mismatches == ["amount"] and read.words[0][0].disputed, (file_text, seen)


def test_a_checksummed_address_ocr_misread_by_one_character_agrees():
    misread = ADDRESS[:10] + ("B" if ADDRESS[10] != "B" else "8") + ADDRESS[11:]
    read = compare(_page(B), [_file(ADDRESS, B)], [_ocr(misread, B)])
    assert read.text == ADDRESS and read.mismatches == []


def test_another_valid_address_is_never_taken_for_a_misread():
    other = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"  # checksummed too
    read = compare(_page(B), [_file(ADDRESS, B)], [_ocr(other, B)])
    assert read.text == other and read.mismatches == ["address"]


def test_an_address_ocr_split_in_two_is_one_word():
    left, right = (70, 10, 300, 30), (305, 10, 360, 30)
    read = compare(_page(B), [], [_ocr(LOWER[:34], left), _ocr(LOWER[34:], right)])
    assert read.text == LOWER


def test_text_without_ink_is_hidden_and_never_in_the_text():
    read = compare(_page(A), [_file("Invoice", A), _file(LOWER, B, order=1)], [_ocr("Invoice", A)])
    assert read.text == "Invoice" and read.hidden == [LOWER]


def test_text_off_the_page_or_too_small_is_hidden():
    off = (-200, 10, -20, 30)
    tiny = (70, 50, 120, 55)  # 5 px at 200 dpi: under 2 pt
    read = compare(_page(A, off, tiny), [_file("Invoice", A), _file("away", off, 1), _file("tiny", tiny, 2)],
                   [_ocr("Invoice", A)])
    assert read.hidden == ["away", "tiny"]


def test_a_value_with_one_character_covered_is_hidden_whole():
    shown = (70, 10, 350, 30)  # the last characters have no ink
    read = compare(_page(shown), [_file(LOWER, B)], [_ocr(LOWER[:-2], shown)])
    assert read.hidden == [LOWER] and LOWER not in read.text


def test_faint_or_tiny_ocr_words_are_dropped():
    faint = (10, 60, 60, 80)
    small_line = (10, 100, 60, 105)
    read = compare(_page(A, small_line), [], [_ocr("Total", A), _ocr("ghost", faint, 1), _ocr("small", small_line, 2)])
    assert read.text == "Total" and read.faint == ["ghost", "small"]


def test_visible_text_ocr_missed_is_kept_on_its_line_and_its_values_checked_by_eye():
    pay, amount = (10, 10, 40, 30), (300, 12, 360, 28)
    read = compare(_page(pay, amount), [_file("Pay", pay), _file("0.5", amount, 1)], [_ocr("Pay", pay)])
    assert read.text == "Pay 0.5" and read.mismatches == ["amount"]
    below = (10, 120, 60, 140)
    read = compare(_page(pay, below), [_file("Pay", pay), _file("Thanks", below, 1)], [_ocr("Pay", pay)])
    assert read.text == "Pay\nThanks" and read.mismatches == []


def test_a_picture_has_no_text_layer_and_lines_follow_ocr():
    read = compare(_page(A, (10, 50, 60, 70), dpi=None), [], [_ocr("Total", A), _ocr("Due", (10, 50, 60, 70), 1)])
    assert read.text == "Total\nDue" and read.hidden == []
