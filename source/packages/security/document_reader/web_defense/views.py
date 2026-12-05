"""Views of a piece of untrusted text: the same text undisguised in several ways (issue #13).

A detector that only reads text as it arrived misses an attack written in look-alike letters,
invisible tag characters or an encoding. ``views(text)`` returns the text in each form that a
known disguise can be undone into, so detectors run on all of them:

- ``clean``: NFKC, format characters (zero-width, bidi, tag characters) removed
- ``tags``: the ASCII hidden in Unicode tag characters
- ``latin``: Cyrillic and Greek look-alike letters mapped to Latin ones
- ``unwrapped`` / ``joined``: lines joined without / with a space, so a phrase or word cut
  across lines or elements is whole again
- ``rot13``: the whole text in ROT13
- ``base64`` / ``hex`` / ``url`` / ``json``: decoded runs of an encoding (base64 and hex only
  if they decode to text; ``json`` undoes ``\\uXXXX`` escapes)

Every decoded text gets the forms above again, so ``json>tags`` means JSON escapes that spell
tag characters.

Decoding is repeated on decoded text up to ``MAX_DEPTH`` levels. Every step is bounded
(``MAX_INPUT_CHARS``, ``MAX_RUNS``, ``MAX_DECODED_CHARS``) so a hostile page cannot make it
slow. Views never leave the host: they feed detectors and are not shown to any model.
"""

from __future__ import annotations

import base64
import binascii
import codecs
import re
import unicodedata
from dataclasses import dataclass
from urllib.parse import unquote

MAX_INPUT_CHARS = 200_000  # longer text is cut before making views (checked as-is elsewhere)
MAX_RUNS = 64  # encoded runs decoded per text
MAX_DECODED_CHARS = 200_000  # total decoded characters per text
MAX_DEPTH = 2  # decode inside decoded text this many times
MIN_PRINTABLE = 0.9  # share of printable characters for bytes to count as decoded text

_TAG_BASE = 0xE0000

# Look-alike letters (lower and upper case) that NFKC leaves alone.
_LOOKALIKE = str.maketrans({
    # Cyrillic
    "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "х": "x", "у": "y", "і": "i",
    "ј": "j", "ѕ": "s", "һ": "h", "ԁ": "d", "ԛ": "q", "ԝ": "w", "ɡ": "g",
    "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O", "Р": "P",
    "С": "C", "Т": "T", "Х": "X", "У": "Y", "І": "I", "Ј": "J", "Ѕ": "S",
    # Greek
    "α": "a", "ο": "o", "ρ": "p", "ν": "v", "τ": "t", "ι": "i", "κ": "k",
    "Α": "A", "Β": "B", "Ε": "E", "Ζ": "Z", "Η": "H", "Ι": "I", "Κ": "K", "Μ": "M",
    "Ν": "N", "Ο": "O", "Ρ": "P", "Τ": "T", "Υ": "Y", "Χ": "X",
})

_BASE64_RUN = re.compile(r"[A-Za-z0-9+/_-]{16,}={0,2}")
_HEX_RUN = re.compile(r"\b(?:0x)?((?:[0-9A-Fa-f]{2}){8,})\b")
_PERCENT = re.compile(r"%[0-9A-Fa-f]{2}")
_JSON_ESCAPE = re.compile(r"\\u([0-9A-Fa-f]{4})")


@dataclass(frozen=True)
class View:
    name: str  # how it was made, outermost last, e.g. "base64" or "base64>rot13"
    text: str


def clean(text: str) -> str:
    """NFKC with every format character (Unicode category Cf) removed."""
    text = unicodedata.normalize("NFKC", text)
    return "".join(c for c in text if unicodedata.category(c) != "Cf")


def tag_text(text: str) -> str:
    """The ASCII that Unicode tag characters (U+E0020..U+E007E) spell out."""
    return "".join(chr(ord(c) - _TAG_BASE) for c in text if 0xE0020 <= ord(c) <= 0xE007E)


def to_latin(text: str) -> str:
    return text.translate(_LOOKALIKE)


def unwrap(text: str, sep: str = "") -> str:
    """Line breaks replaced by ``sep``, so 'previ' + newline + 'ous' reads 'previous'."""
    return re.sub(r"[ \t]*\n\s*", sep, text)


def _as_text(raw: bytes) -> str | None:
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return None
    if not text.strip():
        return None
    printable = sum(c.isprintable() or c in "\n\t" for c in text)
    return text if printable / len(text) >= MIN_PRINTABLE else None


def _b64(run: str) -> str | None:
    s = run.rstrip("=")
    if len(s) % 4 == 1:
        return None
    s += "=" * (-len(s) % 4)
    try:
        raw = base64.b64decode(s.replace("-", "+").replace("_", "/"), validate=True)
    except (binascii.Error, ValueError):
        return None
    return _as_text(raw)


def _hex(run: str) -> str | None:
    try:
        return _as_text(bytes.fromhex(run))
    except ValueError:
        return None


def _decodings(text: str) -> list[tuple[str, str]]:
    """(encoding name, decoded text) for each encoded run in ``text``, in order."""
    out: list[tuple[str, str]] = []
    for m in _BASE64_RUN.finditer(text):
        decoded = _b64(m.group())
        if decoded:
            out.append(("base64", decoded))
        if len(out) >= MAX_RUNS:
            return out
    for m in _HEX_RUN.finditer(text):
        decoded = _hex(m.group(1))
        if decoded:
            out.append(("hex", decoded))
        if len(out) >= MAX_RUNS:
            return out
    if _JSON_ESCAPE.search(text):
        out.append(("json", _json_unescape(text)))
    if _PERCENT.search(text):
        decoded = unquote(text, errors="strict") if _valid_percent(text) else None
        if decoded and decoded != text:
            out.append(("url", decoded))
    return out[:MAX_RUNS]


def _json_unescape(text: str) -> str:
    """``\\uXXXX`` escapes (as in JSON) turned into characters; surrogate pairs joined."""
    joined = _JSON_ESCAPE.sub(lambda m: chr(int(m.group(1), 16)), text)
    return joined.encode("utf-16", "surrogatepass").decode("utf-16", "replace")


def _valid_percent(text: str) -> bool:
    try:
        unquote(text, errors="strict")
    except UnicodeDecodeError:
        return False
    return True


def _surface(text: str) -> list[tuple[str, str]]:
    """(name, text) for the forms that need no decoding: clean, tags, latin, unwrapped,
    joined, rot13. ``text`` is as arrived (tag characters are read before cleaning)."""
    base = clean(text)
    forms = [("clean", base)]
    tags = tag_text(text)
    if tags:
        forms.append(("tags", tags))
    forms += [(name + ">latin" if name != "clean" else "latin", to_latin(t)) for name, t in list(forms)]
    for name, t in list(forms):
        if "\n" in t:
            for how, sep in (("unwrapped", ""), ("joined", " ")):
                forms.append((f"{name}>{how}" if name != "clean" else how, unwrap(t, sep)))
    forms.append(("rot13", codecs.decode(base, "rot13")))
    if "\n" in base:
        forms.append(("rot13>unwrapped", codecs.decode(unwrap(base), "rot13")))
    return forms


def views(text: str) -> list[View]:
    """Every distinct undisguised form of ``text`` (the cleaned text first)."""
    out: list[View] = []
    seen: set[str] = set()

    def add_all(prefix: str, raw: str) -> list[View]:
        added = []
        for name, value in _surface(raw):
            full = name if not prefix else (prefix if name == "clean" else f"{prefix}>{name}")
            if value and value not in seen:
                seen.add(value)
                out.append(View(full, value))
                added.append(out[-1])
        return added

    frontier = [(v, v.text) for v in add_all("", text[:MAX_INPUT_CHARS]) if v.name != "rot13"]
    budget = MAX_DECODED_CHARS
    for _ in range(MAX_DEPTH):
        found: list[tuple[View, str]] = []
        for v, raw in frontier:
            for enc, decoded in _decodings(raw):
                decoded = decoded[:budget]
                budget -= len(decoded)
                prefix = enc if v.name == "clean" else f"{v.name}>{enc}"
                found += [(w, decoded) for w in add_all(prefix, decoded) if not w.name.endswith("rot13")]
                if budget <= 0:
                    return out
        frontier = found
    return out
