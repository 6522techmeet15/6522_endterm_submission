"""What code finds for paying from a document, worked out once when it is checked.

Stored with the document's text in the chat server's general.db (POST /documents there) and given to
the page by read_document, never the text itself. No model is involved:

- ``lines``: every payee with its ETH amount, paired line by line (reader/lines.py), all or none;
- ``fields``: the one payee address and the one amount, when the document has exactly one of each;
  with no address at all, the one payee name a "Pay to:" style label gives (``payee_name``), which
  the page only ever matches against the user's saved contacts (never a recipient by itself);
- ``candidates`` with ``needsUserChoice``: when it has several, the user chooses (the assistant never
  picks one).

Every value is the page's own text. The page and the intent layer treat all of them as outside
content that needs the user's choice before any payment. reader/documents/values.py adds to each
value's source how far it was confirmed and its cut-out.
"""

from __future__ import annotations

import re
from typing import Any

from reader.checks.text import _TOTAL_LINE, _line_total
from reader.keccak import is_valid_eip55
from reader.lines import LineBox, NO_BBOX, find_lines
from reader.textutil import ETH_ADDRESS, find_addresses, find_token, marked_amounts

MAX_CANDIDATES = 20
AMOUNT_SLOTS = 10  # of MAX_CANDIDATES, kept for amounts so they are never crowded out
MAX_VALUE = 64
# ETH and its number on the same line: "ETH" ending one table row must not take the next row's "#" (2, 3...).
_ETH_AMOUNT = re.compile(
    r"(?<![\w.,])(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?!\.\d)[^\S\r\n]*(?:ETH|Ether)\b"
    r"|\b(?:ETH|Ether)[^\S\r\n]*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?![\w,]|\.\d)",
    re.IGNORECASE,
)


def _source(page: int) -> dict[str, Any]:
    return {"page": page, "bbox": list(NO_BBOX), "method": "file_and_picture"}


def _usable_address(value: str) -> bool:
    hex_part = value[2:]
    mixed = hex_part != hex_part.lower() and hex_part != hex_part.upper()
    return ETH_ADDRESS.fullmatch(value) is not None and (not mixed or is_valid_eip55(value))


def _addresses(pages: dict[int, str]) -> list[tuple[str, int]]:
    """Every distinct, well-formed address as a whole token, with the first page it is on."""
    seen: set[str] = set()
    out = []
    for page in sorted(pages):
        for addr in find_addresses(pages[page]):
            if addr.lower() in seen or find_token(addr, pages[page]) is None or not _usable_address(addr):
                continue
            seen.add(addr.lower())
            out.append((addr, page))
    return out


def _amounts(pages: dict[int, str]) -> list[tuple[str, int]]:
    """The totals the document states ("Total", "Amount due"); else its ETH amounts; else its
    currency-marked amounts. Distinct values, first page each, the page's own spelling."""
    for finder in (_totals, _eth_amounts, _marked):
        seen: set[str] = set()
        out = []
        for page in sorted(pages):
            for value in finder(pages[page]):
                key = value.replace(",", "")
                if key not in seen and len(value) <= MAX_VALUE:
                    seen.add(key)
                    out.append((value, page))
        if out:
            return out
    return []


# "Pay to: Asha", "Payee: Asha K", "Payable to: Asha": who is paid. "Billed to" is the customer.
_PAYEE_LABEL = re.compile(
    r"^\s*(?:pay(?:ment)?\s+to|payable\s+to|payee|recipient|beneficiary)\s*:\s*"
    r"([A-Za-z][A-Za-z0-9 .'_-]{0,39}?)\s*$",
    re.IGNORECASE | re.MULTILINE,
)


def _payee_names(pages: dict[int, str]) -> list[tuple[str, int]]:
    """Distinct labelled payee names (not addresses), first page each, the page's own spelling."""
    seen: set[str] = set()
    out = []
    for page in sorted(pages):
        for m in _PAYEE_LABEL.finditer(pages[page]):
            name = m.group(1).strip()
            key = " ".join(name.lower().split())
            if key and key not in seen and not key.startswith("0x"):
                seen.add(key)
                out.append((name, page))
    return out


def _amount_field(value: str, page: int, pages: dict[int, str]) -> dict[str, Any]:
    """An ``amount`` entry. Totals drop their currency ("Total due: 0.25 ETH" gives 0.25), so one that
    its page writes in ETH says so: the intent layer matches a document amount only with its currency."""
    field: dict[str, Any] = {"name": "amount", "value": value, "source": _source(page)}
    if value.replace(",", "") in {v.replace(",", "") for v in _eth_amounts(pages[page])}:
        field["currency"] = "ETH"
    return field


def _in_eth(amounts: list[tuple[str, int]], pages: dict[int, str]) -> bool:
    """The one amount is stated in ETH on its page (totals drop the currency, so it is looked up)."""
    if len(amounts) != 1:
        return False
    value, page = amounts[0]
    return value.replace(",", "") in {v.replace(",", "") for v in _eth_amounts(pages[page])}


def _totals(text: str) -> list[str]:
    """Each totals line's amount. A web page's table puts each cell on its own line ("Total due",
    then "0.0001 ETH"), so a totals label with no amount takes the amount on the line right after it."""
    lines = text.splitlines()
    out = []
    for i, line in enumerate(lines):
        total = _line_total(line)
        if total is None and i + 1 < len(lines) and _TOTAL_LINE.search(line):
            total = _line_total(f"{line} {lines[i + 1]}")  # a totals label, alone on its line
        if total:
            out.append(total)
    return out


def _eth_amounts(text: str) -> list[str]:
    return [m.group(1) or m.group(2) for m in _ETH_AMOUNT.finditer(text)]


def _marked(text: str) -> list[str]:
    return marked_amounts(text)


#: Addresses at or below this are the zero address and the precompiles (0x01-0xff reserved by EIP-7587, 0x100 by
#: RIP-7212): no one holds their keys, so ETH sent there is lost for good.
RESERVED_UP_TO = 0x100


def unsafe_rows(addresses: list[str]) -> list[dict[str, Any]]:
    """The paired rows (numbered from 1) that must not be paid as written: an address whose capital letters break
    its EIP-55 checksum (a typo or a changed letter; the app refuses it), or a reserved system address. Row numbers
    and reasons only, never the address."""
    out: list[dict[str, Any]] = []
    for row, address in enumerate(addresses, start=1):
        digits = address[2:]
        if int(digits, 16) <= RESERVED_UP_TO:
            out.append({"row": row, "why": "reserved"})
        elif digits != digits.lower() and digits != digits.upper() and not is_valid_eip55(address):
            out.append({"row": row, "why": "checksum"})
    return out


def payment_values(pages: dict[int, str], layout: dict[int, list[LineBox]] | None = None) -> dict[str, Any]:
    """``pages``: page number (from 1) -> visible text. The values read_document gives the page."""
    paired = find_lines(pages, layout)
    out: dict[str, Any] = {
        "lines": [line.model_dump(mode="json") for line in paired.lines],
        "unsafeRows": unsafe_rows([line.payee_address for line in paired.lines]),
        "linesTotal": paired.total,
        "statedTotal": paired.stated,
        "linesNote": paired.reason,
        "fields": [],
        "candidates": [],
        "needsUserChoice": False,
    }
    if paired.lines:
        return out
    addresses, amounts = _addresses(pages), _amounts(pages)
    if len(addresses) > 1 and layout:
        # When pairing is unresolved, expose the visible individual ETH amounts as choices.
        individual = _amounts({
            page: "\n".join(line for line in text.splitlines() if not _TOTAL_LINE.search(line))
            for page, text in pages.items()
        })
        individual = [(v, p) for v, p in individual if _in_eth([(v, p)], pages)]
        if individual:
            if len(amounts) == 1 and any(_totals(text) for text in pages.values()):
                out["statedTotal"] = amounts[0][0]
            amounts = individual
    if len(addresses) <= 1 and len(amounts) <= 1:
        fields = [{"name": "payee_address", "value": a, "source": _source(p)} for a, p in addresses]
        names = _payee_names(pages) if not addresses and _in_eth(amounts, pages) else []
        if len(names) == 1:  # no address: the one named payee, for matching a saved contact
            fields.append({"name": "payee_name", "value": names[0][0], "source": _source(names[0][1])})
        fields += [_amount_field(v, p, pages) for v, p in amounts]
        out["fields"] = fields
        return out
    # Several payees or amounts: the document does not settle the payment, so the user chooses.
    fields = []
    if len(addresses) == 1:
        fields.append({"name": "payee_address", "value": addresses[0][0], "source": _source(addresses[0][1])})
        addresses = []
    if len(amounts) == 1:
        fields.append(_amount_field(amounts[0][0], amounts[0][1], pages))
        amounts = []
    addresses = addresses[: MAX_CANDIDATES - min(len(amounts), AMOUNT_SLOTS)]
    candidates = [{"name": "payee_address", "value": a, "source": _source(p)} for a, p in addresses]
    candidates += [_amount_field(v, p, pages) for v, p in amounts[: MAX_CANDIDATES - len(addresses)]]
    out.update(fields=fields, candidates=candidates, needsUserChoice=True)
    return out
