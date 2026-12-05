"""Where the user's saved contacts are written in a message, found by code from the address book, not by
the span tagger: a contact's name must be caught however the tagger reads the sentence.

A message word matches a word of a saved name when, after lower-casing, dropping accents and a trailing
"'s", it is
  - the same word, or that word plus "s" ("rahuls"): exact;
  - for a name word of 5 or more letters, starting with the same letter, within 1 typo (2 from 8
    letters), never with digits: close ("rahol").
A contact is matched by its whole name (its words in a row) or by one word of it. One word that several
contacts share ("priya" with Priya Sharma and Priya Patel) names none of them. Close and shared matches
name no contact: they are hidden, but who they are is the user's choice (the page's "did you mean"
buttons), never a guess.
"""

import re
import unicodedata
from dataclasses import dataclass, field
from itertools import pairwise
from typing import Literal

#: A word of a message or a saved name.
WORD = re.compile(r"[^\W_]+(?:['’][^\W_]+)?")
#: A wallet address written in a message: 0x and 40 hex, never part of a longer word (a 0x private key is 64).
ADDRESS_IN_TEXT = re.compile(r"(?<![0-9A-Za-z])0x[0-9a-fA-F]{40}(?![0-9A-Za-z])")


def find_addresses(text: str) -> list[re.Match[str]]:
    """Where wallet addresses are written in a message, found by code: the tagger leaves them untagged."""
    return list(ADDRESS_IN_TEXT.finditer(text))


def name_key(word: str) -> str:
    """Lower case, accents dropped, a trailing "'s" removed."""
    plain = "".join(c for c in unicodedata.normalize("NFKD", word) if not unicodedata.combining(c))
    return re.sub(r"['’]s$", "", plain.lower())


@dataclass(frozen=True)
class Word:
    start: int
    end: int
    key: str


def words_of(text: str) -> list[Word]:
    return [Word(m.start(), m.end(), name_key(m.group())) for m in WORD.finditer(text)]


def edit_distance(a: str, b: str) -> int:
    """Edits between two words; two swapped neighbouring letters count as one (optimal string alignment)."""
    d = [[i if j == 0 else j if i == 0 else 0 for j in range(len(b) + 1)] for i in range(len(a) + 1)]
    for i in range(1, len(a) + 1):
        for j in range(1, len(b) + 1):
            d[i][j] = min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] != b[j - 1]))
            if i > 1 and j > 1 and a[i - 1] == b[j - 2] and a[i - 2] == b[j - 1]:
                d[i][j] = min(d[i][j], d[i - 2][j - 2] + 1)
    return d[len(a)][len(b)]


Fit = Literal["exact", "close"] | None


def word_fit(word: str, name_word: str) -> Fit:
    """How a message word fits one word of a saved name."""
    if not word or not name_word:
        return None
    if word == name_word or (len(name_word) >= 3 and word == name_word + "s"):
        return "exact"
    if len(name_word) < 5 or any(c.isdigit() for c in word + name_word) or word[0] != name_word[0]:
        return None
    return "close" if edit_distance(word, name_word) <= (2 if len(name_word) >= 8 else 1) else None


@dataclass(frozen=True)
class ContactMatch:
    start: int
    end: int
    text: str
    #: "exact": exactly `contact`. "close": a typo of a name. "shared": a word several contacts share.
    #: Close and shared name no one contact (see `near`).
    match: Literal["exact", "close", "shared"]
    contact: str | None = None
    near: tuple[str, ...] = field(default=())


@dataclass(frozen=True)
class _Candidate:
    start: int
    end: int
    words: int
    fit: Literal["exact", "close"]
    contact: str
    part: bool


def find_contacts(text: str, contacts: list[str]) -> list[ContactMatch]:
    """Every saved contact (by name) written in `text`, longest first and never overlapping, in text order."""
    words = words_of(text)
    names = []
    for n in contacts:
        name_words = words_of(n.strip())
        # What the saved name has between its words ("." in "Rent 0.0005"), spaces ignored.
        gaps = ["".join(n.strip()[a.end : b.start].split()) for a, b in pairwise(name_words)]
        names.append((n.strip(), [w.key for w in name_words], gaps))
    candidates: list[_Candidate] = []

    def cuts_a_number(start: int, end: int) -> bool:
        """True when the span starts or ends inside a number: "rent 0" of "rent 0.0005"."""
        after = re.match(r"[.,]\d", text[end : end + 2]) and text[end - 1].isdigit()
        before = start >= 2 and re.fullmatch(r"\d[.,]", text[start - 2 : start]) and text[start].isdigit()
        return bool(after or before)

    def add(start: int, end: int, count: int, fits: list[Fit], contact: str, part: bool) -> None:
        if cuts_a_number(start, end):
            return
        if all(f is not None for f in fits):
            fit = "exact" if all(f == "exact" for f in fits) else "close"
            candidates.append(_Candidate(start, end, count, fit, contact, part))

    for name, parts, gaps in names:
        if not parts:
            continue
        for i in range(len(words)):
            # The whole name, or words of it in a row ("account 6" of "my account 6"), with only spaces and the
            # name's own punctuation between them. A number alone names no one: "6" is only part of a name next
            # to the rest of it. Never part of a number: "rent 0" of "rent 0.0005" is no match.
            for length in range(min(len(parts), len(words) - i), 0, -1):
                row = words[i : i + length]
                between = ["".join(text[a.end : b.start].split()) for a, b in pairwise(row)]
                for at in range(len(parts) - length + 1):
                    run = parts[at : at + length]
                    part = length < len(parts)
                    if part and length == 1 and run[0].isdigit():
                        continue
                    if between != gaps[at : at + length - 1]:
                        continue
                    add(row[0].start, row[-1].end, length, [word_fit(w.key, p) for w, p in zip(row, run)], name, part)

    # Longest first; at one place a whole name before a word of one, exact before close.
    candidates.sort(key=lambda c: (-(c.end - c.start), -c.words, c.part, c.fit == "close", c.start))
    taken: list[ContactMatch] = []
    for c in candidates:
        if any(t.start < c.end and c.start < t.end for t in taken):
            continue
        here = [o for o in candidates if o.start == c.start and o.end == c.end]
        named = list(dict.fromkeys(o.contact for o in here if o.part == c.part and o.fit == c.fit))
        span = {"start": c.start, "end": c.end, "text": text[c.start : c.end]}
        if c.fit == "exact" and len(named) == 1:
            taken.append(ContactMatch(**span, match="exact", contact=named[0]))
        else:
            near = tuple(dict.fromkeys(o.contact for o in here))
            taken.append(ContactMatch(**span, match="shared" if c.fit == "exact" else "close", near=near))
    return sorted(taken, key=lambda t: t.start)
