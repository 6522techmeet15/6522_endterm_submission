"""Invoice rows read by column: when the text alone cannot say which number on a row is its ETH amount (a whole
number, a row number beside it, a "≈ USD" column), the drawn page's header row can.

A table's header names its ETH column ("ETH", "Amount (ETH)"). Each row's amount is then the one plain number
under that header; every other number on the row (a row number, a quantity, a dollar value in its own column)
is not the amount. It is tried only when the text alone paired no rows (reader/lines.py), and it is all or
none, like lines.py: one row it cannot read gives no rows.

What it refuses, so the header cannot be used to slip a value through:
- no header, or two headers naming ETH: no rows;
- a row whose ETH column holds no number, two numbers, or a number with a currency mark other than ETH;
- a row naming another currency anywhere but under a header naming that currency (a "Token" cell saying USDC
  beside an ETH column: its amount is not ETH);
- a header naming another currency over the same column as ETH;
- a page without a header of its own takes the previous page's column only when it names no currency and its
  addresses sit in the same column as before (the rest of the same table).
Every row it gives then goes through the same checks as rows from text (reader/documents/values.py).
"""

from __future__ import annotations

import re
from decimal import Decimal, InvalidOperation
from typing import Any

from reader.checks.text import _TOTAL_LINE
from reader.documents.compare import PageText, Word
from reader.lines import MAX_LINES
from reader.textutil import ETH_ADDRESS

_ETH_HEADER = re.compile(r"\b(?:ETH|Ether)\b", re.IGNORECASE)
_OTHER_HEADER = re.compile(r"[$€£¥₹]|\b(?:USD|EUR|GBP|USDC|USDT|DAI|BTC|INR|JPY)\b", re.IGNORECASE)
_NUMBER = re.compile(r"\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?")
_SUBTOTAL = re.compile(r"\bsub-?totals?\b", re.IGNORECASE)
_SAME_COLUMN_PX = 12  # how far an address may sit from where it sat on the page before, to be the same column


def _overlaps(box: tuple[int, int, int, int], span: tuple[int, int]) -> bool:
    return min(box[2], span[1]) - max(box[0], span[0]) > 0


def _header(lines: list[list[Word]]) -> tuple[int, tuple[int, int], list] | None | str:
    """The header line's index, the ETH column's span (the label naming ETH, as wide as its words) and the
    boxes of header words naming another currency (a "≈ USD" column);
    None without one; "two" when two labels on one header name ETH, or another currency shares its column."""
    found = []
    for i, words in enumerate(lines):
        text = " ".join(w.text for w in words)
        eth = [w for w in words if _ETH_HEADER.search(w.text)]
        if not eth or _TOTAL_LINE.search(text) or any(ETH_ADDRESS.search(w.text) for w in words):
            continue
        height = max(1, eth[0].box[3] - eth[0].box[1])
        if eth[-1].box[0] - eth[0].box[2] > 2 * height:
            return "two"  # two labels naming ETH on one header
        label = [eth[0]]  # with the words of the same label left of it: "Amount (ETH)"
        for w in sorted((w for w in words if w.box[2] <= eth[0].box[0]), key=lambda w: -w.box[2]):
            if label[-1].box[0] - w.box[2] >= height:
                break
            label.append(w)
        span = (min(w.box[0] for w in label), max(w.box[2] for w in eth))
        under = [w for w in words if _overlaps(w.box, span) and w not in label and w not in eth]
        if any(re.search(r"\d", w.text) for w in label + under):
            continue  # a number under the label: a row naming ETH, not a header
        if any(_OTHER_HEADER.search(w.text) for w in words if _overlaps(w.box, span)):
            return "two"
        others = [w.box for w in words if _OTHER_HEADER.search(w.text)]
        found.append((i, span, others))
    # The header is the last line naming ETH above the first row (a line "Amounts in ETH" above it is not one).
    first_row = next((i for i, words in enumerate(lines) if any(ETH_ADDRESS.search(w.text) for w in words)), len(lines))
    above = [f for f in found if f[0] < first_row]
    return above[-1] if above else None


def _amount_in(words: list[Word], span: tuple[int, int]) -> str | None:
    """The one plain number under the ETH header on a row, or None (none, several, or another currency)."""
    under = [w for w in words if _overlaps(w.box, span) and not ETH_ADDRESS.search(w.text)]
    numbers = []
    for w in under:
        text = w.text.strip("()")
        if not any(c.isalnum() for c in text):
            continue  # a mark left of a table rule
        if _OTHER_HEADER.search(text):
            return None
        if re.fullmatch(r"ETH|Ether", text, re.IGNORECASE):
            continue
        if not _NUMBER.fullmatch(text):
            return None
        numbers.append(text.replace(",", ""))
    return numbers[0] if len(numbers) == 1 else None


def column_lines(read: dict[int, PageText]) -> dict[str, Any] | None:
    """Rows paired by column (the payment ``lines``, their sum, the stated total), or None."""
    lines: list[dict[str, Any]] = []
    stated: list[str] = []
    span: tuple[int, int] | None = None
    others: list = []
    address_x: int | None = None
    for page in sorted(read):
        words_by_line = [ln for ln in read[page].words if ln]
        header = _header(words_by_line)
        if header == "two":
            return None
        if header is None:
            text = " ".join(w.text for ln in words_by_line for w in ln)
            if span is None or _ETH_HEADER.search(text) or _OTHER_HEADER.search(text):
                if any(ETH_ADDRESS.search(w.text) for ln in words_by_line for w in ln) and lines:
                    return None  # rows on a page that cannot be read the same way: none, not some
                continue
            start = 0
        else:
            start, span, others = header[0] + 1, header[1], header[2]  # type: ignore[index,misc]
        for words in words_by_line[start:]:
            text = " ".join(w.text for w in words)
            addresses = [w for w in words if ETH_ADDRESS.fullmatch(w.text.strip(".,;:|"))]
            if _TOTAL_LINE.search(text) or _SUBTOTAL.search(text):
                if addresses:
                    return None
                total = _amount_in(words, span) if _TOTAL_LINE.search(text) and not _SUBTOTAL.search(text) else None
                if total is not None:
                    stated.append(total)
                continue
            if not addresses:
                continue
            if len(addresses) != 1:
                return None
            x = addresses[0].box[0]
            if header is None and (address_x is None or abs(x - address_x) > _SAME_COLUMN_PX):
                return None
            address_x = x if address_x is None or header is not None else address_x
            if any(_OTHER_HEADER.search(w.text) and not any(_overlaps(w.box, (o[0], o[2])) for o in others)
                   for w in words):
                return None  # another currency on the row, not in its own column
            amount = _amount_in(words, span)
            try:
                if amount is None or Decimal(amount) <= 0:
                    return None
            except InvalidOperation:
                return None
            box = (min(w.box[0] for w in words), min(w.box[1] for w in words),
                   max(w.box[2] for w in words), max(w.box[3] for w in words))
            lines.append({"payee_address": addresses[0].text.strip(".,;:|"), "amount": amount, "currency": "ETH",
                          "source": {"page": page + 1, "bbox": list(box)}})
    if not 2 <= len(lines) <= MAX_LINES:
        return None
    total = sum((Decimal(line["amount"]) for line in lines), Decimal(0))
    distinct = sorted(set(stated))
    return {"lines": lines, "linesTotal": format(total.normalize(), "f"),
            "statedTotal": distinct[0] if len(distinct) == 1 else None}
