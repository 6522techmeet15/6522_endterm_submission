"""Payment values, each with how far the reader could confirm it and a cut-out of where it shows.

The values are found in the visible text (reader/payment_values.py). Each is then looked up among its
page's words to find its box, and gets in its ``source``:

- ``check``: ``matched`` when a text-layer word that agrees with what shows stands behind it (a PDF; a
  checksummed address OCR misread by a character or two still agrees, reader/documents/compare.py), never
  when the text layer says another value than shows there; else ``check_by_eye``: a value only OCR read
  (a picture, a picture in a PDF) or one in dispute, which the user compares with the cut-out;
- ``crop``: the number of its cut-out (reader/documents/pixels.py), or None;
- ``method``: ``file_and_picture`` (a PDF: text layer and drawn page) or ``picture_only``.

Cut-outs are for payment values only, within the limits in reader/limits.py.

Before that, what code paired is held against what the page shows (``_refusal``). The rows are dropped
(``linesNote`` says why) when one of them is struck through on the page (cancelled), or is OCR's guess (it
read another value than the file says), or when
the table holds a row code did not pair: a line with an ETH amount and no address, an address OCR could not
read, or a text-layer address in no row. A single payment (one address, one amount) is dropped when a value
of it is struck through, or the document shows several addresses or one that could not be read: it would pay
one payee the whole total.
"""

from __future__ import annotations

import re
from statistics import median
from typing import Any

from reader import limits
from reader.documents.compare import PageText, Word
from reader.documents.models import Crop, PageBitmap, PxBox
from reader.documents.pixels import crop_png
from reader.checks.text import _TOTAL_LINE
from reader.documents.columns import column_lines
from reader.lines import eth_column_page, has_eth_amount
from reader.payment_values import payment_values, unsafe_rows
from reader.textutil import ETH_ADDRESS, find_addresses

_EDGE = ".,;:!?()[]{}\"'"


def _same(token: str, value: str) -> bool:
    token = token.strip(_EDGE)
    if ETH_ADDRESS.fullmatch(value):
        return token == value
    if not re.search(r"\d", token) or token.lower().startswith("0x"):
        return False
    return re.sub(r"[^\d.]", "", token).strip(".") == value.replace(",", "")


def _find(read: PageText | None, value: str, region: PxBox | None = None) -> Word | None:
    for line in (read.words if read else []):
        for word in line:
            if (region is None or _union(region, word.box) == region) and _same(word.text, value):
                return word
    return None


class _Crops:
    """Cut-outs made so far, one per distinct box, within the count and size limits."""

    def __init__(self, bitmaps: dict[int, PageBitmap]) -> None:
        self.bitmaps, self.crops, self.total = bitmaps, [], 0
        self._by_box: dict[tuple[int, PxBox, bool], int] = {}

    def number(self, page: int, box: PxBox, wide: bool = False) -> int | None:
        if (page, box, wide) in self._by_box:
            return self._by_box[(page, box, wide)]
        bitmap = self.bitmaps.get(page)
        made = crop_png(bitmap, box, wide) if bitmap is not None and len(self.crops) < limits.MAX_CROPS else None
        if made is None or self.total + len(made[1]) > limits.MAX_CROPS_TOTAL_BYTES:
            return None
        self.total += len(made[1])
        crop = Crop(number=len(self.crops) + 1, page=page + 1, box=made[0], png=made[1])
        self.crops.append(crop)
        self._by_box[(page, box, wide)] = crop.number
        return crop.number


def _union(a: PxBox, b: PxBox) -> PxBox:
    return (min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3]))


# A word that starts like an address but is not one: an address OCR could not read ("£" for "f", a cut).
_ADDRESS_LIKE = re.compile(r"(?<!\w)[0Oo][xX]\S{20,}")
_SUBTOTAL_LINE = re.compile(r"\bsub-?totals?\b", re.IGNORECASE)
_ROW_PITCHES = 1.5  # how far above the first row and below the last the table reaches, in row pitches


def _unreadable_address(text: str) -> bool:
    return any(not ETH_ADDRESS.fullmatch(m.group(0).strip(_EDGE + "|")) for m in _ADDRESS_LIKE.finditer(text))


def _middle(box: PxBox) -> tuple[int, int]:
    return (box[0] + box[2]) // 2, (box[1] + box[3]) // 2


def _in(box: PxBox, outer: PxBox) -> bool:
    x, y = _middle(box)
    return outer[0] <= x <= outer[2] and outer[1] <= y <= outer[3]


def _table_span(rows: list[PxBox]) -> tuple[float, float] | None:
    """From a little above a page's first paired row to a little below its last: where an unpaired row would be."""
    if not rows:
        return None
    tops = sorted(box[1] for box in rows)
    pitch = median(b - a for a, b in zip(tops, tops[1:])) if len(tops) > 1 else rows[0][3] - rows[0][1]
    return (tops[0] - _ROW_PITCHES * pitch, max(box[3] for box in rows) + _ROW_PITCHES * pitch)


def _document_row(read: dict[int, PageText], page: int, region: PxBox) -> int:
    """The row's number as the user counts it: the addresses the document shows before it, plus one."""
    before = sum(len(r.file_addresses) for p, r in read.items() if p < page)
    here = read[page].file_addresses if page in read else []
    return before + sum(1 for _, box in here if _middle(box)[1] < region[1]) + 1


def _rows_refusal(payment: dict[str, Any], read: dict[int, PageText]) -> str | None:
    """Why the paired rows cannot be offered as the document's whole list, or None."""
    rows: dict[int, list[PxBox]] = {}
    for n, line in enumerate(payment["lines"], start=1):
        page, bbox = line["source"]["page"] - 1, line["source"].get("bbox")
        region = tuple(bbox) if bbox and any(bbox) else None
        if region is not None and read.get(page) is not None and read[page].file_addresses:
            n = _document_row(read, page, region)  # type: ignore[arg-type]
        for value in (line["payee_address"], line["amount"]):
            word = _find(read.get(page), value, region)  # type: ignore[arg-type]
            if word is not None and word.ocr_differs:
                return f"row {n} shows a different address or amount on the page than the file says, so it was not read for sure"
        if region is not None:
            rows.setdefault(page, []).append(region)  # type: ignore[arg-type]
            if any(w.struck and _in(w.box, region) for words in (read[page].words if page in read else []) for w in words):
                return f"row {n} is struck through on the page"
    for page, r in read.items():
        page_rows = rows.get(page, [])
        span = _table_span(page_rows)
        outside = [box for _, box in r.file_addresses if not any(_in(box, row) for row in page_rows)]
        if span is None:
            if len(outside) >= 2:
                return f"page {page + 1} shows addresses that are in no paired row"
            continue
        if any(span[0] <= _middle(box)[1] <= span[1] for box in outside):
            return f"page {page + 1} shows an address in the table that is in no paired row"
        eth_column = eth_column_page(r.text)
        for words in r.words:
            if not words:
                continue
            text = " ".join(w.text for w in words)
            box = (min(w.box[0] for w in words), min(w.box[1] for w in words),
                   max(w.box[2] for w in words), max(w.box[3] for w in words))
            if (not span[0] <= _middle(box)[1] <= span[1] or any(_in(box, row) for row in page_rows)
                    or _TOTAL_LINE.search(text) or _SUBTOTAL_LINE.search(text)):
                continue
            if _unreadable_address(text):
                return f"a row on page {page + 1} has an address that could not be read"
            if has_eth_amount(text, eth_column) and not find_addresses(text):
                return f"a row on page {page + 1} has an ETH amount but no address"
    return None


def _single_refusal(payment: dict[str, Any], read: dict[int, PageText]) -> str | None:
    """Why one address and one amount must not be offered as the document's payment, or None."""
    if not {"payee_address", "amount"} <= {f["name"] for f in payment["fields"]}:
        return None
    for field in payment["fields"]:
        word = _find(read.get(field["source"]["page"] - 1), field["value"])
        if word is not None and word.struck:
            return f"the {field['name'].replace('_', ' ')} is struck through on the page"
    if len({a.lower() for r in read.values() for a, _ in r.file_addresses}) > 1:
        return "the document shows several addresses, and not every one could be paired with its amount"
    if any(_unreadable_address(r.text) for r in read.values()):
        return "the document has an address that could not be read, so it may have several payees"
    return None


#: Why text alone paired no rows, when a table's header may still say which number is the ETH amount. Any other
#: reason (two addresses on a line, an address on the totals line, a zero amount) stands.
_COLUMN_MAY_READ = ("a line whose ETH amount is missing or not clear", "a line in another currency")


def _by_column(payment: dict[str, Any], read: dict[int, PageText]) -> None:
    """When text alone paired no rows for want of a clear amount, rows read by column (reader/documents/columns.py)."""
    if payment["lines"] or payment["linesNote"] not in _COLUMN_MAY_READ:
        return
    found = column_lines(read)
    if found is None:
        return
    payment.update(found, unsafeRows=unsafe_rows([line["payee_address"] for line in found["lines"]]), linesNote=None,
                   fields=[], candidates=[], needsUserChoice=False)


def _drop_struck(payment: dict[str, Any], read: dict[int, PageText]) -> None:
    """A single value or a choice struck through on the page is cancelled: it is never offered. (One OCR read
    differently from the file is offered as the page shows it, checked by eye against its cut-out.)"""
    def guess(entry: dict[str, Any]) -> bool:
        if entry["name"] == "payee_name":
            return False
        word = _find(read.get(entry["source"]["page"] - 1), entry["value"])
        return word is not None and word.struck

    dropped = [e for e in payment["fields"] + payment["candidates"] if guess(e)]
    if not dropped:
        return
    payment["fields"] = [e for e in payment["fields"] if not guess(e)]
    payment["candidates"] = [e for e in payment["candidates"] if not guess(e)]
    if not payment["candidates"]:
        payment["needsUserChoice"] = False
    payment["linesNote"] = payment["linesNote"] or "a value is struck through on the page"


def _refusal(payment: dict[str, Any], read: dict[int, PageText]) -> str | None:
    return _rows_refusal(payment, read) if payment["lines"] else _single_refusal(payment, read)


def attach(read: dict[int, PageText], bitmaps: dict[int, PageBitmap], from_file: bool,
           crops: _Crops | None = None) -> tuple[dict[str, Any], list[Crop]]:
    """The payment values of the visible text (pages 0-based here, 1-based in the values), each with its
    check and cut-out, and the cut-outs."""
    layout = {
        page + 1: [
            (min(w.box[0] for w in line), min(w.box[1] for w in line),
             max(w.box[2] for w in line), max(w.box[3] for w in line))
            for line in r.words if line
        ]
        for page, r in read.items()
    }
    payment = payment_values({page + 1: r.text for page, r in read.items()}, layout)
    _by_column(payment, read)
    if why := _refusal(payment, read):
        payment.update(lines=[], unsafeRows=[], linesTotal=None, statedTotal=None, linesNote=why, fields=[],
                       candidates=[], needsUserChoice=False)
    _drop_struck(payment, read)
    crops = crops or _Crops(bitmaps)
    method = "file_and_picture" if from_file else "picture_only"

    def confirm(source: dict[str, Any], values: list[str]) -> None:
        page = source["page"] - 1
        bbox = source.get("bbox")
        region = tuple(bbox) if bbox and any(bbox) else None
        found = [_find(read.get(page), v, region) for v in values]
        matched = from_file and all(w is not None and w.agreed and not w.disputed for w in found)
        boxes = [w.box for w in found if w is not None]
        box = None
        for b in boxes:
            box = b if box is None else _union(box, b)
        source.update(method=method, check="matched" if matched else "check_by_eye",
                      crop=crops.number(page, box) if box is not None and len(boxes) == len(values) else None)

    for entry in payment["fields"] + payment["candidates"]:
        if entry["name"] != "payee_name":
            confirm(entry["source"], [entry["value"]])
        else:  # matched only against saved contacts, never paid by itself
            entry["source"].update(method=method, check="check_by_eye", crop=None)
    for line in payment["lines"]:
        confirm(line["source"], [line["payee_address"], line["amount"]])
    return payment, crops.crops
