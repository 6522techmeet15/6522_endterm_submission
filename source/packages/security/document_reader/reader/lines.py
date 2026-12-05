"""Invoice lines: payee address and ETH amount paired by code, never by a model.

A payment can be a single text line or a visually grouped block with one address and one ETH amount.
The pairing is all or nothing: if any line with an address cannot be paired, no lines are given,
so "pay every line" can never silently leave a payee out. Lines let the user pay a multi-payee
invoice in one go; they are worked out once, when the document is checked (reader/payment_values.py),
and the page treats them as untrusted document data.
"""

from decimal import Decimal, InvalidOperation
from statistics import median

import re

from reader.checks.text import _TOTAL_LINE, _line_total
from reader.models import InvoiceLine, Source
from reader.textutil import find_addresses, find_token

MAX_LINES = 50
LineBox = tuple[float, float, float, float]
NO_BBOX = (0.0, 0.0, 0.0, 0.0)  # no per-value positions are tracked at this stage

_NUMBER = r"(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)"
# An amount with ETH (or Ether) right after or right before it. Not part of a date or a version.
_ETH_AFTER = re.compile(rf"(?<![\w.,]){_NUMBER}(?!\.\d)\s*(?:ETH|Ether)\b", re.IGNORECASE)
_ETH_BEFORE = re.compile(rf"\b(?:ETH|Ether)\s*{_NUMBER}(?![\w,]|\.\d)", re.IGNORECASE)
# A plain decimal ("0.25"), for a table whose column header says ETH.
_DECIMAL = re.compile(r"(?<![\w.,])(\d+\.\d+)(?![\w,]|\.\d)")
_OTHER_CURRENCY = re.compile(r"[$€£¥₹]|\b(?:USD|EUR|GBP|USDC|USDT|DAI|BTC|INR|JPY)\b", re.IGNORECASE)
_ETH_WORD = re.compile(r"\b(?:ETH|Ether)\b", re.IGNORECASE)


class LinesResult:
    """The paired lines (possibly none), their sum, and the total the document states, if one."""

    def __init__(self, lines: list[InvoiceLine], reason: str | None, total: str | None, stated: str | None,
                 rows: frozenset[tuple[int, str]] = frozenset()):
        self.lines = lines
        self.rows = rows  # (page, text line) of every paired line
        self.reason = reason  # why no lines were given (`linesNote`)
        self.total = total
        self.stated = stated


def eth_column_page(text: str) -> bool:
    """A page that names ETH and no other currency: a bare decimal in a row is ETH (a column header)."""
    return bool(_ETH_WORD.search(text)) and not _OTHER_CURRENCY.search(text)


def has_eth_amount(line: str, eth_column: bool) -> bool:
    """Whether ``line`` holds any ETH amount, one or several, clear or not: a line that would be a payment row
    if it had an address."""
    if _ETH_AFTER.search(line) or _ETH_BEFORE.search(line):
        return True
    return eth_column and bool(_DECIMAL.search(line))


def _amount_on(rest: str, eth_column: bool) -> str | None:
    marked = [m.group(1) for m in _ETH_AFTER.finditer(rest)] + [m.group(1) for m in _ETH_BEFORE.finditer(rest)]
    if marked:
        return marked[0] if len(set(marked)) == 1 else None
    if eth_column and not _ETH_WORD.search(rest):
        plain = _DECIMAL.findall(rest)
        return plain[0] if len(plain) == 1 else None
    return None


def _payment_rows(text: str, boxes: list[LineBox] | None) -> list[tuple[str, LineBox]]:
    lines = text.splitlines()
    if not boxes or len(boxes) != len(lines):
        return [(line, NO_BBOX) for line in lines]

    # Scale the whitespace threshold to the page's typography. Adjacent lines must share
    # a horizontal band and be separated by no more than one typical line height.
    line_height = median(box[3] - box[1] for box in boxes)
    groups: list[list[tuple[str, LineBox]]] = []
    for line, box in zip(lines, boxes, strict=True):
        previous, prior_box = groups[-1][-1] if groups else ("", NO_BBOX)
        overlap = min(prior_box[2], box[2]) - max(prior_box[0], box[0])
        gap = box[1] - prior_box[3]
        if (groups and overlap > 0 and 0 <= gap <= line_height
                and not _TOTAL_LINE.search(previous) and not _TOTAL_LINE.search(line)):
            groups[-1].append((line, box))
        else:
            groups.append([(line, box)])

    rows = []
    for group in groups:
        combined = " ".join(line for line, _ in group)
        addresses = find_addresses(combined)
        amounts = [amount for line, _ in group for pattern in (_ETH_AFTER, _ETH_BEFORE) for amount in pattern.findall(line)]
        # Preserve existing single-line semantics. Only join one explicitly denominated
        # amount with one address when the values are on different lines.
        if (len(group) > 1 and len(addresses) == len(amounts) == 1 and not _OTHER_CURRENCY.search(combined)
                and all(not (addresses[0] in line and _amount_on(line.replace(addresses[0], " "), False))
                        for line, _ in group)):
            region = (min(b[0] for _, b in group), group[0][1][1],
                      max(b[2] for _, b in group), group[-1][1][3])
            rows.append((combined, region))
        else:
            rows.extend(group)
    return rows


def find_lines(visible_text: dict[int, str], layout: dict[int, list[LineBox]] | None = None) -> LinesResult:
    lines: list[InvoiceLine] = []
    rows: set[tuple[int, str]] = set()
    stated: list[str] = []
    for page in sorted(visible_text):
        text = visible_text[page]
        eth_column = eth_column_page(text)
        for raw, box in _payment_rows(text, (layout or {}).get(page)):
            if _TOTAL_LINE.search(raw):
                total = _line_total(raw)
                if total:
                    stated.append(total)
                if find_addresses(raw):
                    return LinesResult([], "an address on a totals line", None, None)
                continue
            addresses = [a for a in find_addresses(raw) if find_token(a, raw) is not None]
            if not addresses:
                continue
            if len({a.lower() for a in addresses}) != 1 or len(addresses) != 1:
                return LinesResult([], "a line with more than one address", None, None)
            address = addresses[0]
            rest = raw.replace(address, " ")
            if _OTHER_CURRENCY.search(rest):
                return LinesResult([], "a line in another currency", None, None)
            amount = _amount_on(rest, eth_column)
            if amount is None:
                return LinesResult([], "a line whose ETH amount is missing or not clear", None, None)
            amount = amount.replace(",", "")
            try:
                if Decimal(amount) <= 0:
                    return LinesResult([], "a line with a zero amount", None, None)
            except InvalidOperation:
                return LinesResult([], "a line whose ETH amount is missing or not clear", None, None)
            lines.append(InvoiceLine(payee_address=address, amount=amount, source=Source(page=page, bbox=box)))
            rows.add((page, raw))
    if len(lines) < 2:
        return LinesResult([], None, None, None)
    if len(lines) > MAX_LINES:
        return LinesResult([], f"more than {MAX_LINES} lines", None, None)
    total = sum((Decimal(line.amount) for line in lines), Decimal(0))
    distinct = sorted(set(stated))
    return LinesResult(lines, None, format(total.normalize(), "f"), distinct[0] if len(distinct) == 1 else None, frozenset(rows))
