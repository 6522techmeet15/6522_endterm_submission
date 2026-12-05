"""Pattern helpers for finding sensitive tokens in document text."""

import re

ETH_ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}")
_AMOUNT = re.compile(r"(?<![\w.,])(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?!\w)")
_URL = re.compile(r"https?://[^\s<>\"']+")
_EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
CURRENCY_BEFORE = re.compile(r"(?:[$€£¥]|\b(?:USD|EUR|GBP|ETH|USDC|USDT|BTC|INR|JPY))\s*$")
CURRENCY_AFTER = re.compile(r"^\s*(?:[$€£¥]|(?:USD|EUR|GBP|ETH|USDC|USDT|BTC|INR|JPY)\b)")
_TWO_DP = re.compile(r"[\d,]+\.\d{2}")


def find_addresses(text: str) -> list[str]:
    return ETH_ADDRESS.findall(text)


def find_amounts(text: str) -> list[str]:
    """Decimal numbers with optional thousands separators; currency symbols/codes are not part of the match."""
    return [m.group(1) for m in _AMOUNT.finditer(ETH_ADDRESS.sub(" ", text))]


def find_urls(text: str) -> list[str]:
    return [u.rstrip(".,;:!?)") for u in _URL.findall(text)]


def find_emails(text: str) -> list[str]:
    return _EMAIL.findall(text)


# How far from a number a currency marker may stand ("ETH 0.80", "0.80   USD"). A fixed window keeps the
# scan linear: searching the whole text before each number was quadratic, so a page or hidden element
# full of numbers could hold a server thread for minutes.
_MARKER_WINDOW = 32


def currency_next_to(text: str, start: int, end: int) -> bool:
    """A currency symbol or code right before ``text[start:end]`` or right after it."""
    before = text[max(0, start - _MARKER_WINDOW - 1):start]
    return CURRENCY_BEFORE.search(before) is not None or CURRENCY_AFTER.match(text[end:end + _MARKER_WINDOW]) is not None


def part_of_a_date(text: str, end: int) -> bool:
    """A number followed by ".digit" is a date or a version ("12.11.2026", "1.2.3"), not an amount."""
    return re.match(r"\.\d", text[end:end + 2]) is not None


def _marked_amount_spans(text: str, *, thousands: bool = True) -> list[tuple[int, int]]:
    # Addresses are blanked with the same number of spaces so positions hold.
    text = ETH_ADDRESS.sub(lambda m: " " * len(m.group()), text)
    found = []
    for m in _AMOUNT.finditer(text):
        value = m.group(1)
        if part_of_a_date(text, m.end()):
            continue
        if _TWO_DP.fullmatch(value) or (thousands and "," in value) or currency_next_to(text, m.start(), m.end()):
            found.append((m.start(1), m.end(1)))
    return found


def marked_amounts(text: str, *, thousands: bool = True) -> list[str]:
    """Amounts that look like money: a currency symbol/code next to them, exactly two
    decimals, or (when ``thousands``) a thousands separator. Bare integers such as
    "Page 2" or "2024" do not count; nor does a number followed by ".digit" (a date
    or version)."""
    return [text[s:e] for s, e in _marked_amount_spans(text, thousands=thousands)]


def _is_ignorable(c: str) -> bool:
    """Zero-width, bidi-control and Unicode tag characters (never drawn as glyphs)."""
    o = ord(c)
    return (
        c in "\u200b\u200c\u200d\u2060\ufeff"
        or 0x202A <= o <= 0x202E
        or 0x2066 <= o <= 0x2069
        or 0xE0000 <= o <= 0xE007F
    )


def sensitive_ranges(text: str) -> list[tuple[int, int]]:
    """(start, end) in ``text`` of every address, money-like amount, URL and email.

    Matching runs with invisible characters removed (so they cannot split a
    token); the ranges are mapped back to positions in the original ``text``."""
    kept = [i for i, c in enumerate(text) if not _is_ignorable(c)]
    clean = "".join(text[i] for i in kept)
    spans = [(m.start(), m.end()) for m in ETH_ADDRESS.finditer(clean)]
    spans += _marked_amount_spans(clean)
    for m in _URL.finditer(clean):
        end = m.start() + len(m.group().rstrip(".,;:!?)"))
        spans.append((m.start(), end))
    spans += [(m.start(), m.end()) for m in _EMAIL.finditer(clean)]
    return sorted({(kept[s], kept[e - 1] + 1) for s, e in spans if e > s})


def is_sensitive(text: str) -> bool:
    """An address, a money-like amount, a URL or an email address."""
    return bool(find_addresses(text) or marked_amounts(text) or find_urls(text) or find_emails(text))


def has_value(text: str) -> bool:
    """Any digit or Ethereum address (font remap sensitivity: every digit matters)."""
    return bool(re.search(r"\d", text) or find_addresses(text))


def norm_ws(text: str) -> str:
    return " ".join(text.split())


def find_token(value: str, text: str) -> str | None:
    """The page's own (whitespace-normalised) text matching ``value`` as a whole token, else None.

    Matching rules are those of ``occurs_as_token``. An empty value matches as ""."""
    value, text = norm_ws(value), norm_ws(text)
    if not value:
        return ""
    if ETH_ADDRESS.search(value) or re.search(r"\d", value):
        # "-" or "(" before a number makes it a different (negative) amount.
        pattern = r"(?<![\w.,(-])" + re.escape(value) + r"(?!\w|[.,]\w)"
        m = re.search(pattern, text)
    else:
        pattern = r"(?<!\w)" + re.escape(value) + r"(?!\w)"
        m = re.search(pattern, text, re.IGNORECASE)
    return m.group(0) if m else None


def occurs_as_token(value: str, text: str) -> bool:
    """``value`` occurs in ``text`` as a whole token (both are whitespace-normalised first).

    Values with a digit or an address must not touch a word character, ".", ",", "-"
    or "(" on the left (so "5.50" is not "-5.50" or "(5.50)"), nor a word character or ".digit" / ",digit" on the right (so "1" is not
    in "10.00" or "15.50" and an address is not the prefix of a longer hex string; a
    sentence-final period is fine). Other values match case-insensitively at word
    boundaries."""
    return find_token(value, text) is not None


_SCHEME_JUNK = re.compile(r"[\x00-\x20\x7f]")


def scheme_of(url: str) -> str:
    """Scheme as a browser sees it: leading space and embedded tabs/newlines are ignored."""
    cleaned = _SCHEME_JUNK.sub("", url)
    m = re.match(r"([a-zA-Z][a-zA-Z0-9+.-]*):", cleaned)
    return m.group(1).lower() if m else ""
