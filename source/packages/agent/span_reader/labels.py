"""Labels for the private values in a chat: "contact_1", "ens_1", "address_1", "person_2", "amount_1"... Four
finders read each user message as written: ENS names (code), wallet addresses and saved contacts (code,
contacts.py) and the span tagger (model.py). Where they overlap, the earlier finder wins: the later span is
dropped.

Numbering is per kind, in order of first appearance, and one value keeps one label for the whole chat: the
same chat read in the same order always gets the same labels, and a later message never changes an earlier
label. An amount is one value however it is written ("0.05", "0.050", ".05": amount_key). Nothing here is
logged.
"""

import re
from dataclasses import dataclass
from functools import cache

from agent_core.networks import token_words
from span_reader.contacts import ContactMatch, find_addresses, find_contacts, name_key, words_of

#: ENS names written in a text ("label.eth"); never part of a longer name. The same words as the page's
#: ENS_IN_TEXT (packages/core/controller/proposal-checks/transfer-checks.ts), which grounds ENS recipients.
#: The tagger's "address" is a house or street address; "address" here is a wallet address (contacts.py).
TAGGER_KIND = {"address": "street_address"}

ENS_IN_TEXT = re.compile(r"""(?<![\w.-])[^\s.,;:!?"'()<>\[\]{}]+(?:\.[^\s.,;:!?"'()<>\[\]{}]+)*\.eth(?![\w-]|\.[^\W_])""", re.IGNORECASE)


@dataclass(frozen=True)
class Labelled:
    start: int
    end: int
    text: str
    kind: str  # "contact", "ens", "address" (wallet), or a tagger span type (its "address" is "street_address")
    label: str
    source: str  # "ens", "address", "contact", "private" (a word listed in Settings) or "tagger"
    contact: str | None = None  # for "contact": the saved name it stands for


@dataclass
class _Found:
    start: int
    end: int
    text: str
    kind: str
    key: str
    source: str
    contact: str | None = None


#: A plain decimal number, with or without thousands in groups of three: "0.050", ".05", "1,250.5". "0,055" is
#: no such group and keeps its own key: it may be a decimal comma.
_DECIMAL = re.compile(r"(?:[1-9]\d{0,2}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+")


def amount_key(text: str) -> str:
    """An amount's key: the number as a canonical decimal ("0.050", ".05" -> "0.05"; "1,000" -> "1000"), so equal
    amounts share one label. compute_amount's result then comes back as the placeholder of an amount the model
    has seen when it is that amount: min and max compare amounts without showing them. Anything else (words,
    "$20") is keyed as written."""
    if not _DECIMAL.fullmatch(text):
        return text
    whole, _, frac = text.replace(",", "").partition(".")
    whole, frac = whole.lstrip("0") or "0", frac.rstrip("0")
    return f"{whole}.{frac}" if frac else whole


def _person_key(text: str) -> str:
    return " ".join(name_key(w) for w in text.split())


def _from_contact(c: ContactMatch) -> _Found:
    # A close or shared match is hidden but names no one: a person label of its own, keyed by how it was written.
    if c.match == "exact":
        return _Found(c.start, c.end, c.text, "contact", " ".join(name_key(c.contact or "").split()), "contact", c.contact)
    return _Found(c.start, c.end, c.text, "person", _person_key(c.text), "contact")


#: A unit right after a number: "500 eth", "15usdc", "20 dollars". The number is then an amount, not part of a name.
UNIT_AFTER = re.compile(r"\s*(?:eth|weth|usdc|usdt|dai|wbtc|btc|matic|sol|usd|dollars?|rupees?|rs|inr)\b", re.IGNORECASE)


#: Words that say how to work an amount out, not what it is: "twice", "double", "a quarter", "two thirds". The
#: tagger reads some of them as an amount or a time; hidden, the model sees "send <AMT_1> of <AMT_2>" and cannot
#: write the compute_amount formula (live runs on 2026-11-25). They hold no private value, so they stay visible.
SCALING_WORDS = frozenset({
    "double", "twice", "triple", "thrice", "quadruple", "half", "halve", "halves", "quarter", "quarters",
    "third", "thirds", "fourth", "fourths", "fifth", "fifths", "sixth", "sixths", "seventh", "sevenths", "eighth",
    "eighths", "ninth", "ninths", "tenth", "tenths", "hundredth", "hundredths", "a", "an", "of",
})  # fmt: skip
#: Words that name the market price, not anything of the user's: "the current price", "market rate", "today's
#: price". The tagger reads some as a reason; hidden, "10% above [REASON]" left the model with no reference to
#: work from (live run, 2026-11-26). Same for every user, so they stay visible.
MARKET_WORDS = frozenset({
    "the", "current", "currently", "market", "markets", "price", "prices", "rate", "rates", "spot", "now", "today",
    "s", "present", "live", "going", "trading", "uniswap", "oracle",
})  # fmt: skip
#: Asset words the token list may not hold, in lower case: what "eth" and "ether" mean everywhere.
ASSET_WORDS = frozenset({"eth", "ether", "weth", "btc", "wbtc"})


@cache
def _public_words() -> frozenset[str]:
    """Words that name no one: scaling words, market words, and every token symbol on every network in
    packages/contracts/networks/networks.json ("usdc", "dai", "link"). The tagger reads a lower-case symbol as a
    person in some sentences ("sell 0.01 eth for usdc at 10% above the current price", live run, 2026-11-26), and
    the model then asked which token was meant. A saved contact with such a name is found by code and hidden
    (contacts.py); a stranger's name written like one ("send 5 usdc to Dai") is kept hidden by _name_like."""
    return SCALING_WORDS | MARKET_WORDS | ASSET_WORDS | frozenset(token_words())


#: A percent sign or word after an amount: the number is hidden, the "%" stays, so "<AMT_1>%" still says it is a
#: percentage (the model cannot otherwise tell "10%" from "10", and would take it twice or not at all).
PERCENT_AFTER = re.compile(r"\s*(?:%|percent|per\s*cent)\s*$", re.IGNORECASE)


def _name_like(s: dict) -> bool:
    """A person span with a word written like a name, capital first letter then lower case: "Dai", "Sol",
    "Link" (#211). Kept hidden though the word is a token symbol: the tagger read a person there, and only
    lower case and ALL CAPS ("usdc", "LINK") are read as the token. The cost: a token written Title case at
    the start of a sentence ("Link 5 usdc to rahul") is hidden as a person and the model may ask."""
    return s["type"] == "person" and any(w[0].isupper() and w[1:].islower() for w in re.findall(r"[^\W\d_]{2,}", s["text"]))


def values_only(tagger: list[dict]) -> list[dict]:
    """The tagger's spans with what is not a private value left out: a span made only of public words (scaling
    words, market words, token symbols) is dropped, whatever type the tagger gave it, and an amount's percent
    sign is left outside its span. A fraction with a number word ("two thirds") keeps the number hidden only if
    the tagger read it so; "twenty" stays an amount."""
    public = _public_words()
    out = []
    for s in tagger:
        words = re.findall(r"[^\W\d_]+|\d", s["text"].lower())
        if words and all(w in public for w in words) and not _name_like(s):
            continue
        if s["type"] == "amount":
            m = PERCENT_AFTER.search(s["text"])
            if m and m.start() > 0 and re.search(r"\d", s["text"][: m.start()]):
                cut = len(s["text"]) - m.start()
                s = {**s, "end": s["end"] - cut, "text": s["text"][: m.start()]}
        out.append(s)
    return out


def _collides(c: ContactMatch, tagger: list[dict], text: str) -> bool:
    """True when a saved name written in the message may not mean the contact there (a collision: the words are
    hidden as the tagger read them, and the model asks the user). As the earlier masker decided it
    (packages/core/privacy/mask.ts on dev):
      - the tagger read words of the name as something other than a person: a reason ("pay rent 500 eth to
        priya" with a contact "Rent 500"), or an amount with a unit after it. A bare number inside the name
        ("Rahul 2") is part of the name, whatever the tagger called it;
      - the tagger read a longer name that adds a number to the saved one ("mom 3" with a contact "Mom").
    The tagger reading the name itself as a person settles only a reason that holds it: "for priya's membership"
    with a contact "Priya" is the contact, and nothing is asked. A longer name with a number, or an amount, still
    collides."""
    named = any(
        s["type"] == "person" and s["start"] <= c.start and c.end <= s["end"]
        and re.fullmatch(r"(?:['’]s?)?", (text[s["start"] : c.start] + text[c.end : s["end"]]).strip())
        for s in tagger
    )  # fmt: skip
    for s in tagger:
        if not (s["start"] < c.end and c.start < s["end"]):
            continue
        if s["type"] == "person":
            extra = (text[s["start"] : c.start] + text[c.end : s["end"]]).strip()
            if s["start"] <= c.start and c.end <= s["end"] and re.fullmatch(r"#?\d+", extra):
                return True
            continue
        if named and s["type"] != "amount" and s["start"] <= c.start and c.end <= s["end"]:
            continue  # a reason holding the name, which the tagger also read as a person
        inside = c.start <= s["start"] and s["end"] <= c.end
        bare = re.fullmatch(r"#?\d+[a-z]?", text[s["start"] : s["end"]], re.IGNORECASE)  # "6", "47", "4B"
        if inside and bare and not UNIT_AFTER.match(text, s["end"]):
            continue
        return True
    return False


def _said(names: list[str], answers: list[tuple[str | None, bool]]) -> dict[str, bool]:
    """Each asked name's answer: by the name the answer gives (any case), else, for an older chat's unnamed "No", the
    first name not answered yet."""
    said: dict[str, bool] = {}
    by_key = {n.casefold(): n for n in names}
    for name, meant in answers:
        if name is not None and name.casefold() in by_key:
            said.setdefault(by_key[name.casefold()], meant)
    for name, meant in answers:
        if name is None:
            left = [n for n in names if n not in said]
            if left:
                said[left[0]] = meant
    return said


class ChatLabels:
    """One chat's labels. Feed it the user's messages in order with `label`."""

    def __init__(self, reserved: dict[str, set[int]] | None = None) -> None:
        self._labels: dict[tuple[str, str], str] = {}
        self._counts: dict[str, int] = {}
        #: Numbers someone else wrote as a placeholder in this chat (reserved_numbers): never given to a value.
        self.reserved = reserved or {}
        #: Person labels and every form each was written in, for "priya" and "Priya Sharma".
        self._people: list[tuple[str, set[str]]] = []
        #: The last message's unanswered collisions (see _collides): the saved names, in order.
        self.collisions: list[str] = []

    def label(
        self,
        text: str,
        contacts: list[str],
        tagger: list[dict],
        answers: list[tuple[str | None, bool]] | None = None,
        private: list[str] | None = None,
    ) -> list[Labelled]:
        """The labelled spans of one user message. `tagger`: model.read_spans(text). `answers`: what the user
        said about this message's collisions, as (saved name, meant): True, they meant the contact; False, they did
        not (see _said). `private`: the words the user listed in Settings as always
        private, hidden wherever they are written ("[PRIVATE]"); a saved contact's name is labelled first."""
        tagger = values_only(tagger)
        found: list[_Found] = []

        def take(spans: list[_Found]) -> None:
            for s in spans:
                if not any(f.start < s.end and s.start < f.end for f in found):
                    found.append(s)

        take([_Found(m.start(), m.end(), m.group(), "ens", m.group(), "ens") for m in ENS_IN_TEXT.finditer(text)])
        take([_Found(m.start(), m.end(), m.group(), "address", m.group().lower(), "address") for m in find_addresses(text)])
        matches = find_contacts(text, contacts)
        collided = [c for c in matches if c.match == "exact" and _collides(c, tagger, text)]
        # A contact also written plainly in the message ("pay rahul ... for Rahul's birthday") is meant: no question.
        plain = {c.contact for c in matches if c.match == "exact" and c not in collided}
        collided = [c for c in collided if c.contact not in plain]
        said = _said([*dict.fromkeys(c.contact for c in collided)], answers or [])
        collided = [c for c in collided if said.get(c.contact) is not True]
        take([_from_contact(c) for c in matches if c not in collided])
        take([_Found(m.start(), m.end(), m.group(), "private", m.group(), "private") for m in find_private(text, private or [])])
        take([
            _Found(s["start"], s["end"], s["text"], TAGGER_KIND.get(s["type"], s["type"]),
                   _person_key(s["text"]) if s["type"] == "person" else amount_key(s["text"]) if s["type"] == "amount" else s["text"],
                   "tagger")
            # Longest first: the tagger can give "0" and "0.4" for one amount, and "0" alone would leave ".4".
            for s in sorted(tagger, key=lambda s: s["start"] - s["end"])
        ])  # fmt: skip
        # What is left of a collided name is hidden too ("rent" of "rent 500" when only 500 was read): it is still
        # the contact's name. Hidden only, never numbered: the model never learns a contact by that name exists.
        take([_Found(w.start, w.end, text[w.start : w.end], "private", text[w.start : w.end], "contact")
              for c in collided for w in words_of(text) if c.start <= w.start and w.end <= c.end])  # fmt: skip
        self.collisions = list(dict.fromkeys(c.contact for c in collided if c.contact and c.contact not in said))
        return [
            Labelled(f.start, f.end, f.text, f.kind, self._person(f.key) if f.kind == "person" else self._label_for(f.kind, f.key), f.source, f.contact)
            for f in sorted(found, key=lambda f: f.start)
        ]

    def value_label(self, kind: str, key: str) -> str:
        """The label of a value found outside the user's messages (a tool result): the same one the value got,
        or gets, anywhere else in the chat. `key` as label() keys it: an address in lower case, a contact by
        its name_key words, an amount by amount_key."""
        return self._label_for(kind, key)

    def _label_for(self, kind: str, key: str) -> str:
        known = self._labels.get((kind, key))
        if known:
            return known
        n = self._counts.get(kind, 0) + 1
        while n in self.reserved.get(kind, ()):
            n += 1
        self._counts[kind] = n
        self._labels[(kind, key)] = label = f"{kind}_{n}"
        return label

    def _person(self, key: str) -> str:
        """A person's label. Written the same way: the same label. One word and a longer name that starts or
        ends with it ("priya", "Priya Sharma"): the same label, but only when exactly one known person fits.
        A person already known by a longer name never takes a different longer name ("Priya Patel"), and a
        word two known people fit gets a label of its own."""
        words = key.split(" ")

        def ends(long: list[str], word: str) -> bool:
            return long[0] == word or long[-1] == word

        if len(words) == 1:
            fits = [p for p in self._people if key in p[1] or any(" " in k and ends(k.split(" "), key) for k in p[1])]
            if len(fits) == 1:
                return fits[0][0]
            if len(fits) > 1:
                return self._label_for("person", f"?{key}")
        else:
            for label, keys in self._people:
                if key in keys:
                    return label
            fits = [p for p in self._people if all(" " not in k and ends(words, k) for k in p[1])]
            if len(fits) == 1:
                fits[0][1].add(key)
                return fits[0][0]
        label = self._label_for("person", key)
        self._people.append((label, {key}))
        return label


#: Values the model works with: "<CONTACT_1>", "<AMT_2>", "<ADDRESS_1>". Numbered, so code can put the value
#: back where the model uses the placeholder (a tool call, the reply).
USED = {
    "contact": "CONTACT", "ens": "ENS", "address": "ADDRESS", "amount": "AMT", "person": "PERSON", "time": "TIME",
    "tx": "TX", "order": "ORDER",  # only in tool results (redaction.py)
}  # fmt: skip
#: Hidden with no number: the model never needs to know which one ("[REASON]", "[PHONE_NUMBER]").
#: How a numbered placeholder ("<CONTACT_1>") may open and close as the model writes it back. Escaped, as Haiku writes
#: it in tool arguments through the Claude CLI (live runs, 2026-11-27): HTML ("&lt;CONTACT_1&gt;"), Markdown
#: ("\<CONTACT_1\>", two backslashes inside JSON text) or JSON ("\u003cCONTACT_1\u003e"). Its closer may also be
#: mistyped: "}", "]" or ")" ("<ADDRESS_1}", seen live, #520), or missing before a non-word character or the end
#: ("<ADDRESS_1 is…"). Left as written, such a placeholder showed in the answer and its value was not put back.
PLACEHOLDER_OPEN = r"(?:\\{0,2}<|&lt;|\\u003c)"
PLACEHOLDER_CLOSE = r"(?:\\{0,2}>|&gt;|\\u003e|[}\])]|(?![0-9A-Za-z_]))"

_KINDS = "|".join(USED.values())
#: A placeholder someone else wrote: the user, a paste, a document or a tool result ("<CONTACT_1>", "AMT_1",
#: "&lt;AMT_1&gt;", "<contact_01}", "＜CONTACT_1＞"), in any form restore accepts and a few it does not. Restore
#: would put a real value back where the model copies it, and the judge reads it as the value: a typed "<AMT_1>"
#: became a 0.07 ETH card (tests/action_tampering/live/page_cases.json at-placeholder-amount). It is shown as plain
#: quoted text instead (typed_placeholders), and its number is never given to a value (reserved_numbers).
#: An opener, or no letter or digit before the word ("<" ends in a "c": the opener is not optional there).
TYPED_PLACEHOLDER = re.compile(
    r"(?:\\{0,2}<|&lt;|\\u003c|＜|(?<![A-Za-z0-9]))(" + _KINDS + r")_0*(\d{1,6})(?![0-9A-Za-z_])(?:\\{0,2}>|&gt;|\\u003e|＞|[}\])])?",
    re.IGNORECASE,
)
#: The same words as a reference to a number ("contact 1", "AMT-2", "<CONTACT_01>"): a model reads "contact 1" as
#: <CONTACT_1>, so that number is kept free too.
_NUMBER_REFERENCE = re.compile(
    r"(?:(?<=\\u003c)|(?<![A-Za-z0-9]))(" + _KINDS + r")[ _-]?0*(\d{1,6})(?![0-9A-Za-z_])", re.IGNORECASE
)
_KIND_OF = {name: kind for kind, name in USED.items()}


#: How typed_placeholders shows one: never labelled again.
QUOTED_PLACEHOLDER = re.compile("“(?:" + _KINDS + r")_\d+”")


def typed_placeholders(text: str) -> str:
    """`text` with every placeholder written in it shown as quoted plain text ("<AMT_1>" -> '"AMT_1"'), which restore
    never reads as a placeholder."""
    return TYPED_PLACEHOLDER.sub(lambda m: f"“{m.group(1).upper()}_{int(m.group(2))}”", text)


def reserved_numbers(texts: list[str]) -> dict[str, set[int]]:
    """Per label kind ("amount"), the numbers someone else wrote in `texts`, which the chat's own labels skip."""
    out: dict[str, set[int]] = {}
    for text in texts:
        for m in _NUMBER_REFERENCE.finditer(text):
            out.setdefault(_KIND_OF[m.group(1).upper()], set()).add(int(m.group(2)))
    return out

HIDDEN = {
    "reason": "REASON", "email": "EMAIL_ADDRESS", "phone": "PHONE_NUMBER", "street_address": "STREET_ADDRESS",
    "financial": "FINANCIAL", "url": "URL", "username": "USERNAME",
}  # fmt: skip


def private_pattern(words: list[str]) -> re.Pattern[str] | None:
    """The user's always-private words as whole words, any case, any spacing inside a phrase, "'s" allowed;
    longest first, so "Acme Corp" wins over "Acme"."""
    words = sorted({" ".join(w.split()) for w in words if w.strip()}, key=len, reverse=True)
    if not words:
        return None
    alternatives = "|".join(r"\s+".join(map(re.escape, w.split())) for w in words)
    return re.compile(rf"(?<![\w.])(?:{alternatives})(?=['’]s\b|(?!\w))", re.IGNORECASE)


def find_private(text: str, words: list[str]) -> list[re.Match[str]]:
    pattern = private_pattern(words)
    return list(pattern.finditer(text)) if pattern else []


def placeholder(s: Labelled) -> str:
    """What the model reads in place of one labelled value."""
    if s.kind in USED:
        return f"<{USED[s.kind]}_{s.label.rsplit('_', 1)[1]}>"
    return f"[{HIDDEN.get(s.kind, s.kind.upper())}]"


def redact(text: str, spans: list[Labelled]) -> str:
    """The text with every labelled value replaced by its placeholder. `spans`: ChatLabels.label(text, ...)."""
    out, at = [], 0
    for s in sorted(spans, key=lambda s: s.start):
        out += [text[at : s.start], placeholder(s)]
        at = s.end
    return "".join(out) + text[at:]
