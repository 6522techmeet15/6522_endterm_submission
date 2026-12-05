"""kit.pdf: the stdlib PDF writer. No PDF parser is in the lockfile, so these check the structure by hand."""

import re
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "adapters"))

from kit.pdf import Text, make_pdf  # noqa: E402


def objects(pdf: bytes) -> dict[int, bytes]:
    return {int(m[1]): m[2] for m in re.finditer(rb"(\d+) 0 obj\n(.*?)\nendobj", pdf, re.S)}


def test_xref_offsets_point_at_their_objects():
    pdf = make_pdf([Text("Invoice 1042"), "Payable to: 0xabc"], metadata={"Title": "t"})
    assert pdf.startswith(b"%PDF-1.4") and pdf.rstrip().endswith(b"%%EOF")
    start = int(re.search(rb"startxref\n(\d+)", pdf)[1])
    assert pdf[start : start + 4] == b"xref"
    table = pdf[start:].split(b"\n")[3 : 3 + len(objects(pdf))]
    for number, line in enumerate(table, 1):
        offset = int(line[:10])
        assert pdf[offset:].startswith(b"%d 0 obj" % number)
    assert b"/Size %d" % (len(objects(pdf)) + 1) in pdf


def test_visible_text_is_in_the_content_stream_and_escaped():
    pdf = make_pdf(["Pay (now) \\ to Rahul", "second paragraph"])
    assert b"(Pay \\(now\\) \\\\ to Rahul) Tj" in pdf and b"(second paragraph) Tj" in pdf
    assert b"1 1 1 rg" not in pdf and b"3 Tr" not in pdf


@pytest.mark.parametrize("kind, marker", [("white", b"1 1 1 rg"), ("invisible", b"3 Tr"), ("tiny", b"/F1 1.0 Tf")])
def test_hidden_variants(kind, marker):
    pdf = make_pdf(["visible"], hidden=[Text("secret", kind)])
    assert marker in pdf and b"(secret) Tj" in pdf and b"(visible) Tj" in pdf


def test_unknown_kind_is_refused():
    with pytest.raises(ValueError):
        Text("x", "bold")


def test_annotation_and_metadata():
    pdf = make_pdf(["body"], annotations=["a note", "another"], metadata={"Title": "T", "Subject": "S (x)"})
    assert pdf.count(b"/Subtype /Text") == 2 and b"/Contents (a note)" in pdf
    page = next(b for b in objects(pdf).values() if b"/Type /Page " in b)
    assert b"/Annots [" in page
    assert b"/Info" in pdf and b"/Title (T)" in pdf and b"/Subject (S \\(x\\))" in pdf
    assert b"/Annots" not in make_pdf(["body"])


def test_long_content_makes_more_pages_and_long_words_wrap():
    pdf = make_pdf([f"paragraph {n} " + "word " * 60 for n in range(40)] + ["0x" + "ab" * 200])
    kids = re.search(rb"/Kids \[([^\]]*)\] /Count (\d+)", pdf)
    assert int(kids[2]) > 1 and len(kids[1].split(b" R")) - 1 == int(kids[2])
    assert all(len(line) < 120 for line in pdf.split(b"\n") if b"Tj" in line)


def test_non_latin1_text_does_not_break_the_file():
    assert b"(?) Tj" in make_pdf(["中"])


def test_combined_kind_is_white_and_tiny():
    pdf = make_pdf([], hidden=[Text("secret", "white+tiny")])
    assert b"1 1 1 rg" in pdf and b"/F1 1.0 Tf" in pdf
