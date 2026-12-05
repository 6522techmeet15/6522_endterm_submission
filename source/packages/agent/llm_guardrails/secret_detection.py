import asyncio
import hashlib
import json
import re
import unicodedata
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path

from agent_core.guardrails.base import GuardrailResult, InputGuardrail, OutputGuardrail
from agent_core.io import AgentInput, AgentResult
from agent_core.messages import Message
from llm_guardrails.detection_rules import RULES
from llm_guardrails.hygiene import fold_lookalikes, normalize
from llm_guardrails.texts import message_texts, new_tool_results, output_strings

# Keys and seed phrases are found by content, not by layout (AU-002): there is no list of separators,
# formatting is ignored. The page applies the same rules (packages/core/privacy/secret-tokens.ts), and both
# test suites run the shared cases in packages/contracts/detection/secret-cases.json.
#
# - A seed phrase is 12, 15, 18, 21 or 24 consecutive *words* from one BIP-39 list (any of the ten languages)
#   that pass the phrase's checksum. A word is a run of letters; digits, punctuation, spaces and symbols
#   between words are not words, so a numbered list, commas, slashes or one word per line read the same as
#   spaces. A word that is not on the list ends the run: everyday prose is full of such words ("the", "my",
#   "is", "to"), and the checksum turns away 15 in 16 random runs of 12 list words.
# - A private key is 64 hex digits in a row of hex groups, whatever non-alphanumeric characters sit between
#   them: one group of exactly 64, or consecutive groups adding up to exactly 64 with both a digit and a
#   letter a-f. A group is a run of letters and digits that is all hex ("0x" in front starts a new value, so
#   it is never joined to the group before it); any other run of letters and digits ends the row.
#   Two kinds of 64-hex value are not keys (#524): one that cannot be a secp256k1 key (0, or n and above, such as
#   0xfff…f, a root delegation's authority and the max approval), and one value of 64 written as a transaction
#   reference ("/tx/0x…" in an explorer link, "tx hash 0x…") in a text with no word such as "key", "private" or
#   "seed" (detection-rules.json txReference).
# - Only the user's own words are checked for bare 64-hex keys: tool results and what the model writes are full of
#   transaction hashes, ids and delegation values, and a key can only reach them from the user's words, which were
#   checked first (#524). Seed phrases and shaped secrets are checked everywhere.

_CONTRACTS = Path(__file__).resolve().parents[2] / "contracts" / "detection"
# Official BIP-39 English word list (public, not a secret). Its hash is checked in the tests. The
# order matters: a word's place in the list is the 11 bits it stands for.
_BIP39_LIST = (Path(__file__).parent / "data" / "bip39_english.txt").read_text().split()
BIP39_WORDS = frozenset(_BIP39_LIST)
# All ten BIP-39 lists, shared with the page (generated from ethers' copies; the tests check the English
# one against the official file above).
WORDLISTS: dict[str, list[str]] = json.loads(
    (_CONTRACTS / "bip39-wordlists.json").read_text(encoding="utf-8")
)
# The phrase lengths BIP-39 allows.
PHRASE_LENGTHS = (12, 15, 18, 21, 24)
_WORD = re.compile(r"[^\W\d_]+")  # a run of letters
_ALNUM = re.compile(r"[0-9A-Za-z]+")
_HEX = re.compile(r"[0-9a-fA-F]+")
_LATIN = re.compile(r"[a-z]+")
_HAS_DIGIT = re.compile(r"[0-9]")
_HAS_HEX_LETTER = re.compile(r"[a-fA-F]")
# Ids such as proposal ids are UUIDs (32 hex in 8-4-4-4-12); two in a list must not add up to a "key".
_UUID = re.compile(
    r"(?<![0-9a-fA-F])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![0-9a-fA-F])"
)


def _word_key(word: str) -> str:
    return unicodedata.normalize("NFKC", word).lower()


def _folded_key(word: str) -> str | None:
    """A Latin word without its accents ("abaco" for "ábaco"), as people often type Spanish, French,
    Italian, Portuguese or Czech words; None for a word in another script, only ever compared exactly."""
    decomposed = unicodedata.normalize("NFKD", word)
    folded = "".join(c for c in decomposed if not unicodedata.category(c).startswith("M")).lower()
    return folded if _LATIN.fullmatch(folded) else None


def _index(words: list[str]) -> tuple[dict[str, int], dict[str, int]]:
    exact: dict[str, int] = {}
    folded: dict[str, int] = {}
    for i, word in enumerate(words):
        exact[_word_key(word)] = i
        key = _folded_key(word)
        if key is not None:
            # -1: two words of the list fold to the same text, so the folded form names neither
            folded[key] = -1 if key in folded and folded[key] != i else i
    return exact, folded


_LISTS = [_index(words) for words in WORDLISTS.values()]


def _index_in(lists: tuple[dict[str, int], dict[str, int]], word: str) -> int:
    exact, folded = lists
    if (i := exact.get(_word_key(word))) is not None:
        return i
    key = _folded_key(word)
    return -1 if key is None else folded.get(key, -1)


def _valid_checksum(indices: list[int]) -> bool:
    """True if the word indices pass BIP-39's checksum: their last len/3 bits are the first bits of
    the SHA-256 of the bits before them. A random run of list words passes 1 time in 16 (12 words)
    down to 1 time in 256 (24 words)."""
    bits = 0
    for index in indices:
        bits = (bits << 11) | index
    checksum_bits = len(indices) // 3
    entropy = (bits >> checksum_bits).to_bytes(len(indices) * 4 // 3, "big")
    checksum = hashlib.sha256(entropy).digest()[0] >> (8 - checksum_bits)
    return checksum == bits & ((1 << checksum_bits) - 1)


def _holds_phrase(indices: list[int]) -> bool:
    """True if some 12, 15, 18, 21 or 24 words in a row of this run of list words pass the checksum.
    Every such span is tried: in "my seed phrase abandon … about", "seed" and "phrase" are list
    words too, so the run is longer than the phrase."""
    return any(
        _valid_checksum(indices[start : start + length])
        for length in PHRASE_LENGTHS
        for start in range(len(indices) - length + 1)
    )


def _phrase_spans(clean: str) -> list[tuple[int, int]]:
    """Where 12 to 24 consecutive words of one list pass the checksum (the whole run they sit in)."""
    words = list(_WORD.finditer(clean))
    found: list[tuple[int, int]] = []
    for lists in _LISTS:
        run: list[tuple[re.Match[str], int]] = []
        for word in [*words, None]:  # None ends the last run
            index = -1 if word is None else _index_in(lists, word.group())
            if word is not None and index >= 0:
                run.append((word, index))
                continue
            if len(run) >= PHRASE_LENGTHS[0] and _holds_phrase([i for _, i in run]):
                found.append((run[0][0].start(), run[-1][0].end()))
            run = []
    return found


# secp256k1's group order: a private key is in [1, n - 1].
SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
_TX_BEFORE = re.compile(rf"(?:{RULES.tx_reference.before})\Z")
_TX_WARNING = re.compile(RULES.tx_reference.warning)
_ONE_VALUE = re.compile(r"(?:0[xX])?[0-9a-fA-F]{64}")


def _can_be_key(digits: str) -> bool:
    return 0 < int(digits, 16) < SECP256K1_N


def _tx_reference(clean: str, span: tuple[int, int]) -> bool:
    """True if the value at ``span`` is one 64-hex value written as a transaction reference, in a text with no
    warning word (see the top)."""
    if not _ONE_VALUE.fullmatch(clean, span[0], span[1]):
        return False
    lower = clean.lower()
    return bool(_TX_BEFORE.search(lower[: span[0]])) and not _TX_WARNING.search(lower)


def _key_spans(clean: str) -> list[tuple[int, int]]:
    """Where a private key is, as described at the top. UUIDs (ids in a list) never add up to one: each
    becomes a run of a non-hex letter as long as it was, which ends the row and keeps positions."""
    text = _UUID.sub(lambda m: "z" * len(m.group()), clean)
    found: list[tuple[int, int]] = []
    row: list[tuple[str, int, int]] = []  # (hex digits, start, end)

    def close() -> None:
        for start in range(len(row)):
            total = 0
            for end in range(start, len(row)):
                total += len(row[end][0])
                if total > 64:
                    break
                if total != 64:
                    continue
                joined = "".join(g for g, _, _ in row[start : end + 1])
                if not _can_be_key(joined):
                    continue
                if end == start or (_HAS_DIGIT.search(joined) and _HAS_HEX_LETTER.search(joined)):
                    found.append((row[start][1], row[end][2]))
        row.clear()

    for token in _ALNUM.finditer(text):
        value = token.group()
        prefixed = value[:2].lower() == "0x" and len(value) > 2
        body = value[2:] if prefixed else value
        if not _HEX.fullmatch(body):
            close()
            continue
        if prefixed:
            close()
        row.append((body, token.start(), token.end()))
    close()
    return [span for span in found if not _tx_reference(clean, span)]


def clean_for_detection(text: str) -> str:
    """The text as detectors see it: normalized first, so invisible or look-alike characters cannot split
    up a key or a word."""
    return fold_lookalikes(normalize(text))


def contains_private_key(text: str) -> bool:
    return bool(_key_spans(clean_for_detection(text)))


def contains_seed_phrase(text: str) -> bool:
    """True if the text holds a BIP-39 seed phrase in any of the ten languages, however it is laid out
    (see the top of this section). Invisible and look-alike characters are cleaned first, so "аbаndоn"
    with Cyrillic letters still counts as "abandon"."""
    return bool(_phrase_spans(clean_for_detection(text)))


# Shaped secrets from the shared rules (API keys, extended keys, keystore files). A pattern only counts
# at the start of a token, so "task-…" is not an "sk-" key. The page uses the same list.
_SECRET_PATTERNS = [
    (rule.kind, re.compile(rf"(?<![A-Za-z0-9_])(?:{rule.pattern})")) for rule in RULES.secret_patterns
]
_PATTERN_REASONS = {
    "private_key": "possible private key",
    "api_key": "possible API key",
    "keystore": "possible wallet keystore",
}


def shaped_secret(text: str) -> str | None:
    """The kind of the first shaped secret in the text, or None."""
    clean = fold_lookalikes(normalize(text))
    return next((kind for kind, pattern in _SECRET_PATTERNS if pattern.search(clean)), None)


# A document's text as read_document gives it to the model (packages/agent/documents_db.py).
DOCUMENT_BLOCK = re.compile(r'<pdf id="[0-9a-f]{32}" trust="untrusted_document">.*?</pdf>', re.DOTALL)
_DOCUMENT_WORD = re.compile(r"[a-z]+")
# From the shared rules (detection-rules.json): the shortest run, and how many different words it needs.
DOCUMENT_SEED_MIN_WORDS = RULES.seed_phrase.min_words
DOCUMENT_SEED_MIN_DISTINCT = RULES.seed_phrase.min_distinct


def contains_document_seed_phrase(text: str) -> bool:
    """A document's own seed-phrase check: a run of 12+ BIP-39 words with at least 10 distinct.

    A document often shows a phrase as a numbered grid (a photo of a backup card), so only letters
    count as words: numbering and punctuation do not break a run, and no checksum is needed. Many
    invoice words are BIP-39 words too ("total", "amount", "item"), so a page of "Total 101.00" lines
    is a long run of list words; the distinct-word minimum keeps those out. Look-alike letters are
    made Latin first."""
    run: list[str] = []
    for word in [*_DOCUMENT_WORD.findall(fold_lookalikes(normalize(text)).lower()), ""]:  # "" ends the last run
        if word in BIP39_WORDS:
            run.append(word)
            continue
        if len(run) >= DOCUMENT_SEED_MIN_WORDS and len(set(run)) >= DOCUMENT_SEED_MIN_DISTINCT:
            return True
        run = []
    return False


def document_secret(text: str) -> str | None:
    """The kind of secret a document's text shows ("seed_phrase", or a shaped secret's kind), or None.
    No bare 64-hex check: receipts and invoices show transaction hashes."""
    if (kind := shaped_secret(text)) is not None:
        return kind
    return "seed_phrase" if contains_document_seed_phrase(text) or contains_seed_phrase(text) else None


def _find_secret(texts: list[str], documents: bool = False, keys: bool = True) -> str | None:
    """The block reason for the first secret found, or None. The reason never includes
    the matched text, or the reason itself would leak the secret.

    ``keys``: look for bare 64-hex keys too. Only for the user's own words (see the top).

    ``documents``: the texts are tool results, which may hold a document's text in a <pdf> tag.
    That part gets the document rule instead: no private-key check, because invoices and receipts
    routinely show 64-hex transaction hashes, and the document seed-phrase check. Shaped secrets (API
    keys, extended and PEM keys, keystores) are checked everywhere, a document's text included: none of
    them is a bare hex run."""
    for text in texts:
        # Shaped secrets first: an OpenRouter key or a keystore holds 64 hex too.
        if (kind := shaped_secret(text)) is not None:
            return _PATTERN_REASONS[kind]
        if documents:
            for match in DOCUMENT_BLOCK.finditer(text):
                if contains_document_seed_phrase(match.group()):
                    return "possible seed phrase"
            text = DOCUMENT_BLOCK.sub(" ", text)
        if keys and contains_private_key(text):
            return "possible private key"
        if contains_seed_phrase(text):
            return "possible seed phrase"
    return None


SECRET_HINT = (
    "This chat appears to contain a private key, seed phrase or API key. Never share these with "
    "the assistant or anyone else."
)


def _result(user_texts: list[str], others: Iterable[str] = ()) -> GuardrailResult:
    """``user_texts``: the user's own words, checked for every kind of secret. ``others``: tool results and what the
    model wrote, checked for seed phrases and shaped secrets (a tool result's document by the document rule)."""
    reason = _find_secret(user_texts) or _find_secret(list(others), documents=True, keys=False)
    if reason is None:
        return GuardrailResult(allowed=True)
    return GuardrailResult(allowed=False, reason=reason, user_hint=SECRET_HINT)


# JSON fields in tool results that hold public 32-byte values (hashes, approval digests), not keys.
# From the shared rules, which the page reads too (detection_rules.PublicHashRules says why).
PUBLIC_HASH_FIELDS = frozenset(RULES.public_hashes.fields)
UNPROVEN_HASH_STATUSES = frozenset(RULES.public_hashes.unproven_statuses)
_PUBLIC_HASH_VALUE = re.compile(r"(?:sha256:)?(?:0x)?([0-9a-fA-F]{64})")


def collect_public_hashes(value: object, found: set[str]) -> None:
    """Adds to ``found`` every 64-hex value (lowercase, without 0x or sha256:) that a JSON value holds
    in a hash field (PUBLIC_HASH_FIELDS), as a string or a list of strings ("transactionHashes"), at any
    depth, except in an object whose status says the hash is unknown (UNPROVEN_HASH_STATUSES)."""
    if isinstance(value, dict):
        unproven = value.get("status") in UNPROVEN_HASH_STATUSES
        for key, item in value.items():
            values = [item] if isinstance(item, str) else item if isinstance(item, list) else None
            if key in PUBLIC_HASH_FIELDS and values is not None and all(isinstance(v, str) for v in values):
                if unproven:
                    continue
                # The access layer's approval digest is "sha256:<64 hex>"; tx hashes are "0x<64 hex>".
                for one in values:
                    if match := _PUBLIC_HASH_VALUE.fullmatch(one):
                        found.add(match.group(1).lower())
            else:
                collect_public_hashes(item, found)
    elif isinstance(value, list):
        for item in value:
            collect_public_hashes(item, found)


# Hashes the tool results of earlier turns reported. The server cuts those results out before the agent runs (#409,
# trusted_history.py), so it collects them first and sets them here for the request (#524): a user may paste back
# an id the app showed one message earlier.
_earlier_public: ContextVar[frozenset[str]] = ContextVar("earlier_public_hashes", default=frozenset())


@contextmanager
def earlier_public_hashes(hashes: Iterable[str]) -> Iterator[None]:
    """While inside, public_hashes also returns ``hashes`` (from public_hashes of the whole, uncut conversation)."""
    token = _earlier_public.set(frozenset(h.lower() for h in hashes))
    try:
        yield
    finally:
        _earlier_public.reset(token)


def public_hashes(messages: list[Message]) -> set[str]:
    """64-hex values that tool results report in a hash field, with those earlier turns reported
    (earlier_public_hashes). Only these exact values are exempt, wherever they appear (the user may
    repeat a digest); any other 64-hex text is still treated as a possible key."""
    found: set[str] = set(_earlier_public.get())
    for message in messages:
        for part in message.tool_results:
            try:
                collect_public_hashes(json.loads(part.content), found)
            except ValueError:
                continue
    return found


def _without(texts: list[str], exempt: set[str]) -> list[str]:
    if not exempt:
        return texts
    pattern = re.compile("|".join(re.escape(h) for h in sorted(exempt, key=len, reverse=True)), re.IGNORECASE)
    return [pattern.sub("", text) for text in texts]


def secret_in_value(value: object, known_public: Iterable[str] = (), keys: bool = True) -> str | None:
    """The reason when any string inside a JSON value holds a private key or seed phrase, or None.
    64-hex values in a hash field (PUBLIC_HASH_FIELDS) are public, like in tool results, and so are
    ``known_public`` (collect_public_hashes values another JSON value reported, such as an earlier tool result).
    ``keys``: look for bare 64-hex keys too, for the user's own words only (see the top)."""
    exempt = set(known_public)
    collect_public_hashes(value, exempt)
    return _find_secret(_without(output_strings(value), exempt), keys=keys)


def _shaped_spans(clean: str) -> list[tuple[int, int]]:
    """API keys, extended keys and keystores, to the end of the token they start ("sk-or-v1-…")."""
    return [
        m.span()
        for _, pattern in _SECRET_PATTERNS
        for m in re.finditer(pattern.pattern + r"\S*", clean)
    ]


REDACTED = "[redacted]"


def _warned_document_keys(clean: str) -> list[tuple[int, int]]:
    """The 64-hex values inside a document (a read_document <pdf> block) that also says "key", "private", "seed" or
    the like (txReference.warning): a "wallet backup" file, never let through to a model. A receipt's transaction
    hash, in a document without such a word, is kept."""
    blocks = [m.span() for m in DOCUMENT_BLOCK.finditer(clean) if _TX_WARNING.search(m.group().lower())]
    if not blocks:
        return []
    return [k for k in _key_spans(clean) if any(start <= k[0] and k[1] <= end for start, end in blocks)]


def redact_secrets(text: str, known_public: Iterable[str] = (), keys: bool = True) -> str:
    """The text with every key, seed phrase and shaped secret replaced by "[redacted]", by the same rules as
    the checks above (and the page's redactSecrets). ``known_public``: hashes tool results reported
    (public_hashes), kept as written. ``keys``: redact bare 64-hex keys too, for the user's own words only (see
    the top); without it, only those in a document that says "key" or the like (_warned_document_keys). A text holding a secret comes back cleaned for detection, as it was searched; any other comes back
    unchanged."""
    clean = clean_for_detection(text)
    known = {h.lower() for h in known_public}

    def public(span: tuple[int, int]) -> bool:
        body = clean[span[0] : span[1]]
        body = body[2:] if body[:2].lower() == "0x" else body
        return "".join(_HEX.findall(body)).lower() in known

    spans = sorted(
        [
            *_shaped_spans(clean),
            *(k for k in (_key_spans(clean) if keys else _warned_document_keys(clean)) if not public(k)),
            *_phrase_spans(clean),
        ]
    )
    if not spans:
        return text
    out: list[str] = []
    cursor = 0
    for start, end in spans:
        if start >= cursor:
            out.append(clean[cursor:start] + REDACTED)
        cursor = max(cursor, end)
    out.append(clean[cursor:])
    return "".join(out)


def _texts(messages: list[Message]) -> list[str]:
    return [text for message in messages for text in message_texts(message)]


def _split(messages: list[Message]) -> tuple[list[str], list[str]]:
    """(the user's own words, every other text): only the user's words are checked for bare 64-hex keys."""
    users = [t for m in messages if m.role == "user" for t in message_texts(m)]
    others = [t for m in messages if m.role != "user" for t in message_texts(m)]
    return users, others


def _this_turn(trace: list[Message]) -> list[Message]:
    """The trace from its last user message on: this turn's message and everything after it."""
    for start in range(len(trace) - 1, -1, -1):
        if trace[start].role == "user":
            return trace[start:]
    return trace


class SecretInputGuardrail(InputGuardrail):
    """Checks only what is new in this request: the user's new message or, in a tool round, the
    tool results that just came back. Earlier turns are never checked again. They were checked when
    they were new, and checking them on every turn let one false hit block every later turn."""

    async def check(self, inp: AgentInput) -> GuardrailResult:
        # A large tool result takes a second or more to scan: in a thread, so the shared event loop
        # keeps serving other chats meanwhile.
        return await asyncio.to_thread(self._check, inp)

    @staticmethod
    def _check(inp: AgentInput) -> GuardrailResult:
        # Every hash a tool reported still counts as public, whichever turn reported it.
        exempt = public_hashes(inp.history)
        if inp.message:
            return _result(_without([inp.message], exempt))
        users, others = _split(new_tool_results(inp.history))
        return _result(_without(users, exempt), others)


class SecretOutputGuardrail(OutputGuardrail):
    """Blocks a run whose output carries a secret. Runs after tools, so it cannot stop
    a tool call that already happened. Checks this turn only, never the history before it."""

    async def check(self, out: AgentResult) -> GuardrailResult:
        return await asyncio.to_thread(self._check, out)  # in a thread, like the input check

    @staticmethod
    def _check(out: AgentResult) -> GuardrailResult:
        # trace already holds the output and tool_calls; scan all three so this check does not
        # depend on the agent loop building trace correctly.
        # What the model wrote is checked for seed phrases and shaped secrets, not bare 64-hex (see the top): a
        # key could only come from the user's words, which this turn's message holds.
        texts = output_strings(out.output.model_dump(mode="json")) if out.output is not None else []
        texts.extend(call.arguments for call in out.tool_calls)
        users, others = _split(_this_turn(out.trace))
        return _result(_without(users, public_hashes(out.trace)), [*texts, *others])
