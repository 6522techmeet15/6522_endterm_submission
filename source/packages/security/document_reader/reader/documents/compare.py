"""One page: what OCR read where there is visible ink, compared with the PDF's text layer.

- A word OCR read is kept only where its ink stands out and its line is big enough to read; the rest
  were too faint or too small to see (``faint``).
- A text-layer word is hidden when half of it or more lies outside the page, or where it should be there
  is no visible ink, or its text is too small to read (``hidden``, in the file's order). A word holding a
  value (an address or any number) needs ink under every character.
- Visible text-layer words and the OCR words they overlap are matched as groups (one word of either may
  span several of the other, e.g. an address OCR split in two). A group holding an address or an
  amount must read the same both ways (OCR's O-for-0 slip in an address undone; a checksummed address
  OCR misread by a character or two still agrees), or it is a mismatch: the text keeps what OCR saw and
  the user checks the value by eye against a crop of the page. Otherwise, when they agree
  (equal, or one letter apart for a word of four or more letters and no digits), the file's exact
  characters are kept.
- Visible text-layer words no OCR word overlaps are kept (the ink is there; OCR missed it), placed in
  the OCR line at their height, else in a new line; a value among them is checked by eye.

The page's text is its lines in reading order, each line's words left to right.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from reader import limits
from reader.documents.models import FileWord, OcrWord, PageBitmap, PxBox
from reader.documents.visibility import big_enough, visible
from reader.keccak import is_valid_eip55
from reader.links.check import edit_distance
from reader.textutil import ETH_ADDRESS, find_addresses

_EDGE_PUNCT = ".,;:!?()[]{}\"'`«»“”‘’"
_HEX_PART = re.compile(r"[0-9a-fA-F]+")


@dataclass
class Word:
    """A word of the page's text: its box, whether a text-layer word that agrees with what shows stands
    behind it (``agreed``: its characters are the file's own), and whether the text layer says another
    value than shows there (``disputed``): either OCR read nothing there (the file's characters are kept) or
    OCR read another value (``ocr_differs``: the characters are OCR's, a guess that may be wrong)."""

    text: str
    box: PxBox
    agreed: bool = False
    disputed: bool = False
    ocr_differs: bool = False
    struck: bool = False  # a line runs through it on the drawn page (reader/documents/rules.py)
    file_text: str | None = None  # a disputed word: what the file says there (reader/documents/reread.py)


@dataclass
class _Line:
    box: PxBox
    words: list[Word] = field(default_factory=list)


@dataclass
class PageText:
    words: list[list[Word]]  # lines, in reading order
    hidden: list[str]
    faint: list[str]
    mismatches: list[str]  # "address" or "amount", one per group that reads differently
    hidden_why: list[str] = field(default_factory=list)  # per hidden word: off page, too small, no ink, partly no ink
    hidden_boxes: list[PxBox] = field(default_factory=list)  # per hidden word
    faint_boxes: list[PxBox] = field(default_factory=list)  # per faint word
    # The visible text-layer words that are an address, with their boxes: how many addresses the page shows,
    # whatever OCR made of them (reader/documents/values.py checks every one is in a paired row).
    file_addresses: list[tuple[str, PxBox]] = field(default_factory=list)

    @property
    def text(self) -> str:
        return "\n".join(" ".join(w.text for w in line) for line in self.words if line)


def _area(box: PxBox) -> int:
    return max(0, box[2] - box[0]) * max(0, box[3] - box[1])


def _intersection(a: PxBox, b: PxBox) -> PxBox:
    return (max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3]))


def _overlaps(a: PxBox, b: PxBox) -> bool:
    smaller = min(_area(a), _area(b))
    return smaller > 0 and _area(_intersection(a, b)) >= limits.MIN_OVERLAP * smaller


def _union(boxes: list[PxBox]) -> PxBox:
    return (min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes))


def _norm(text: str) -> str:
    return "".join(text.split()).strip(_EDGE_PUNCT)


def _value_kind(text: str) -> str | None:
    """Every digit matters (a font can draw one digit for another), so any number counts as an amount."""
    if find_addresses(text):
        return "address"
    if re.search(r"\d", text):
        return "amount"
    return None


# OCR's classic slips in an address: the letter O for 0, "£" for f and "¢" for c (in a monospace face), and an
# "O" read in front of the "0x". None of these characters is hex, so no font can show a real address with one.
_OCR_ADDRESS = re.compile(r"[Oo]?[0Oo][xX][0-9a-fA-FOo£¢]{40}")
_OCR_HEX = str.maketrans({"O": "0", "o": "0", "£": "f", "¢": "c"})
# A number OCR read with a zero drawn in a bold or slashed monospace face taken for "@", "O" or "o".
_OCR_NUMBER = re.compile(r"[\d@Oo][\d@Oo,]*(?:\.[\d@Oo]+)?|\.[\d@Oo]+")
_OCR_ZERO = str.maketrans({"@": "0", "O": "0", "o": "0"})


def _as_read(text: str) -> str:
    """What OCR read, joined (an address it split in two is one again), with its classic slips undone:
    the letter O for the digit 0 in an address (O is never a hex digit, so no font can show a real
    address with one), and "@", O or o for 0 in a number that has at least one real digit ("@.25").
    None of these is a digit, so a font that draws one digit for another still reads differently."""
    value = _norm(text)
    if _OCR_ADDRESS.fullmatch(value):
        return "0x" + value[-40:].translate(_OCR_HEX)
    if _OCR_NUMBER.fullmatch(value) and re.search(r"\d", value):
        return value.translate(_OCR_ZERO)
    return value


def _misread(file_value: str, seen: str) -> bool:
    """OCR misread a checksummed address: the file's carries a valid EIP-55 checksum, OCR's reading is at
    most two characters off and has none. A font drawing another address to fool the user would show a
    valid one, far more than two characters away."""
    if not (ETH_ADDRESS.fullmatch(file_value) and file_value[2:] not in (file_value[2:].lower(), file_value[2:].upper())
            and is_valid_eip55(file_value)):
        return False
    if ETH_ADDRESS.fullmatch(seen) and is_valid_eip55(seen):
        return False
    return edit_distance(file_value, seen, 2) <= 2


def _same_value(file_value: str, seen: str) -> bool:
    """The file's value and what OCR read (slips undone) are the same. An address written all in lower case
    (or all upper) carries no checksum, so its case is not part of it; a checksummed one must match exactly
    (or be ``_misread``)."""
    if file_value == seen:
        return True
    digits = file_value[2:]
    return (bool(ETH_ADDRESS.fullmatch(file_value)) and digits in (digits.lower(), digits.upper())
            and file_value.lower() == seen.lower())


def _agree(file_text: str, seen: str) -> bool:
    a, b = _norm(file_text), _norm(seen)
    if a == b:
        return True
    return len(a) >= 4 and not re.search(r"\d", a + b) and edit_distance(a.lower(), b.lower(), 1) <= 1


def _visible_file_word(page: PageBitmap, word: FileWord) -> bool:
    """On the page, big enough, with ink where it is; a word holding a value needs ink under every one of
    its characters (else part of an address could be covered and the rest still pass as shown)."""
    if _area(_intersection(word.box, (0, 0, page.width, page.height))) < limits.MIN_ON_PAGE * _area(word.box):
        return False
    if page.dpi is not None and not big_enough(word.box[3] - word.box[1], page.dpi):
        return False
    if not visible(page.grey, page.width, page.height, word.box):
        return False
    if _value_kind(word.text) is None:
        return True
    return all(visible(page.grey, page.width, page.height, box) for box in word.chars)


def _hidden_why(page: PageBitmap, word: FileWord) -> str:
    """Why a text-layer word is not shown on the drawn page: outside the page, too small, no ink where it is,
    or no ink under some character of a value. (The file's own way of hiding it is not visible in pixels.)"""
    if _area(_intersection(word.box, (0, 0, page.width, page.height))) < limits.MIN_ON_PAGE * _area(word.box):
        return "off page"
    if page.dpi is not None and not big_enough(word.box[3] - word.box[1], page.dpi):
        return "too small"
    if not visible(page.grey, page.width, page.height, word.box):
        return "no ink"
    return "partly no ink"


def _groups(file_words: list[FileWord], ocr_words: list[OcrWord]) -> list[tuple[list[int], list[int]]]:
    """Connected groups of overlapping (file word indexes, OCR word indexes); every word in one group."""
    parent = list(range(len(file_words) + len(ocr_words)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for fi, fw in enumerate(file_words):
        for oi, ow in enumerate(ocr_words):
            if _overlaps(fw.box, ow.box):
                parent[find(fi)] = find(len(file_words) + oi)
    groups: dict[int, tuple[list[int], list[int]]] = {}
    for i in range(len(parent)):
        files, ocrs = groups.setdefault(find(i), ([], []))
        (files if i < len(file_words) else ocrs).append(i if i < len(file_words) else i - len(file_words))
    return list(groups.values())


def _join_split_addresses(line: list[Word]) -> list[Word]:
    """OCR sometimes splits an address at a gap between glyphs: words that together are exactly one
    address are joined back."""
    out: list[Word] = []
    i = 0
    while i < len(line):
        word = line[i]
        if word.text.startswith("0x") and not ETH_ADDRESS.fullmatch(word.text):
            text, j = word.text, i + 1
            while j < len(line) and len(text) < 42 and _HEX_PART.fullmatch(line[j].text):
                text += line[j].text
                j += 1
            if ETH_ADDRESS.fullmatch(text) and j > i + 1:
                parts = line[i:j]
                out.append(Word(text, _union([w.box for w in parts]), all(w.agreed for w in parts),
                                any(w.disputed for w in parts), any(w.ocr_differs for w in parts),
                                file_text="".join(w.file_text for w in parts)  # type: ignore[misc]
                                if all(w.file_text for w in parts) else None))
                i = j
                continue
        out.append(word)
        i += 1
    return out


def compare(page: PageBitmap, file_words: list[FileWord], ocr_words: list[OcrWord]) -> PageText:
    """The page's visible text (``file_words`` empty for a picture uploaded by itself)."""
    kept: list[OcrWord] = []
    faint: list[str] = []
    faint_boxes: list[PxBox] = []
    for word in ocr_words:
        line_ok = big_enough(word.line_box[3] - word.line_box[1], page.dpi)
        if line_ok and visible(page.grey, page.width, page.height, word.box):
            kept.append(word)
        else:
            faint.append(word.text)
            faint_boxes.append(word.box)
    shown: list[FileWord] = []
    hidden: list[FileWord] = []
    hidden_why: list[str] = []
    for word in sorted(file_words, key=lambda w: w.order):
        if _visible_file_word(page, word):
            shown.append(word)
        else:
            hidden.append(word)
            hidden_why.append(_hidden_why(page, word))

    lines: dict[int, _Line] = {}
    for word in kept:
        lines.setdefault(word.line, _Line(word.line_box))
    placed: dict[int, Word] = {}  # first OCR word of a group -> the group's word
    orphans: list[Word] = []
    mismatches: list[str] = []
    for files, ocrs in _groups(shown, kept):
        file_text = " ".join(shown[i].text for i in sorted(files, key=lambda i: shown[i].order))
        if not ocrs:
            # Ink is there but OCR read nothing: kept, and a value it holds is checked by eye.
            orphans += [Word(shown[i].text, shown[i].box, disputed=_value_kind(shown[i].text) is not None,
                             file_text=shown[i].text) for i in files]
            mismatches += [k for i in files if (k := _value_kind(shown[i].text))]
            continue
        ocrs.sort(key=lambda i: (kept[i].line, kept[i].box[0]))
        seen = " ".join(kept[i].text for i in ocrs)
        box = _union([kept[i].box for i in ocrs] + [shown[i].box for i in files])
        kind = _value_kind(file_text) if files else None
        if not files:
            word = Word(seen, box)
        elif (kind and not _same_value(_norm(file_text), _as_read(seen))
              and not _misread(_norm(file_text), _as_read(seen))):
            # The page shows something else than the file says (a font that draws one digit for another, a
            # bar over most of an address) or OCR misread it. Only what shows goes forward; the user checks
            # the value by eye against a crop of the page.
            mismatches.append(kind)
            read = _as_read(seen)
            word = Word(read if _OCR_ADDRESS.fullmatch(read) else seen, box, disputed=True, ocr_differs=True,
                        file_text=file_text)
        elif kind or _agree(file_text, seen):
            word = Word(file_text, box, agreed=True)
        else:
            word = Word(seen, box)
        placed[ocrs[0]] = word
    for i, word in enumerate(kept):
        if i in placed:
            lines[word.line].words.append(placed[i])
    ordered = [lines[n] for n in sorted(lines)]
    for orphan in sorted(orphans, key=lambda w: (w.box[1], w.box[0])):
        cy = (orphan.box[1] + orphan.box[3]) // 2
        home = next((ln for ln in ordered if ln.box[1] <= cy < ln.box[3]), None)  # the line at its height
        if home is None:
            home = _Line(orphan.box)
            at = next((i for i, ln in enumerate(ordered) if ln.box[1] > cy), len(ordered))
            ordered.insert(at, home)
        home.words.append(orphan)
    words = [_join_split_addresses(sorted(ln.words, key=lambda w: w.box[0])) for ln in ordered]
    return PageText(words=words, hidden=[w.text for w in hidden], faint=faint, mismatches=mismatches,
                    hidden_why=hidden_why, hidden_boxes=[w.box for w in hidden], faint_boxes=faint_boxes,
                    file_addresses=[(a, w.box) for w in shown for a in find_addresses(w.text)])
