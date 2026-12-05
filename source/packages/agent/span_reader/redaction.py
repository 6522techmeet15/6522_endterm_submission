"""What a hosted model reads of a chat, and how its answer is put back: the user's messages with their private
values replaced by placeholders (labels.py), the values in tool results that identify the user hidden the same
way, and the model's tool calls and reply with <KIND_n> placeholders replaced by the values again before they
reach the page.

The page keeps the chat with real values, so on every request the same chat is labelled again: the labels
are the same each time (labels.py), and the server keeps nothing between requests. The model's own earlier
turns came back to the page restored, so their values are swapped for the same placeholders again. A chat
started on a model on this computer reaches a hosted one the same way: every earlier turn is labelled again,
and the values a local model wrote its own way ("4,321.10", "1.23", "0x15d3…6A65") are swapped too (_forms).
A clock time the user wrote is also hidden in the 24-hour form restore_call and the tools write it ("9pm" as
"21:00", also right after a date's "T") and with am or pm spelled another way (_time_forms, #495).

In tool results only what identifies the user is hidden (_Chat.tool_result): wallet addresses other than
public contracts, transaction hashes, CoW order ids, contact and ENS names, the user's amounts in every form
(whole units, wei, raw, USD, and in sentences), call data, and the people and hidden values the user wrote
when a result quotes them. Fees, prices, networks and the rest are kept. A document's own text, the <pdf> block
the chat server adds to a read_document result (document_context.py), is labelled like a user message (in
pieces the span reader can read), with its markup kept; the rest of that result is hidden like any other. The
words the user listed in Settings as always private (private_words_db.py) are hidden everywhere, documents
included, as "[PRIVATE]".

Hidden values ("[REASON]", "[PHONE_NUMBER]") have no number and are never put back.
"""

import json
import re
from dataclasses import dataclass, field
from decimal import ROUND_HALF_UP, Decimal
from typing import Any

from agent_core.messages import Message, TextPart, ToolCallPart, ToolResultPart
from llm_guardrails.secret_detection import DOCUMENT_BLOCK
from span_reader.clock import clock, with_clock
from span_reader.contacts import ADDRESS_IN_TEXT, name_key
from span_reader.labels import (
    ENS_IN_TEXT,
    PLACEHOLDER_CLOSE,
    PLACEHOLDER_OPEN,
    QUOTED_PLACEHOLDER,
    USED,
    ChatLabels,
    Labelled,
    amount_key,
    placeholder,
    private_pattern,
    redact,
    reserved_numbers,
    typed_placeholders,
)
from span_reader.model import MAX_CHARS, SpanReaderUnavailable

#: A numbered placeholder the model may write: "<CONTACT_1>", "<AMT_2>", "<TX_1>"; also escaped or with a mistyped
#: closer (labels.py PLACEHOLDER_OPEN, PLACEHOLDER_CLOSE).
PLACEHOLDER = re.compile(PLACEHOLDER_OPEN + r"((?:" + "|".join(USED.values()) + r")_\d+)" + PLACEHOLDER_CLOSE)
#: An address as the page shortens it in titles and summaries: "0x1234…abcd".
SHORT_ADDRESS = re.compile(r"(?<![0-9A-Za-z])0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}(?![0-9A-Za-z])")
#: Tool result keys whose addresses are public contracts (tokens, routers, price feeds, ENS contracts, MetaMask's
#: permission contract), the same for every user: kept. A spender is kept too: allowances are not hidden.
PUBLIC_KEYS = frozenset({
    "token", "tokenIn", "tokenOut", "sellToken", "buyToken", "asset", "router", "spender", "feed", "registry",
    "resolver", "delegationManager",
})  # fmt: skip
#: Keys holding transaction hashes: anyone can look one up and find the sender.
HASH_KEYS = frozenset({"txHash", "transactionHash", "transactionHashes"})
#: Keys holding the user's own amounts (balances, transfers, swaps, orders, allowances, permission limits) in any
#: form: whole units, wei, raw, USD. With the time and network an exact amount finds the transaction, and so the
#: wallet. Fees, gas and prices are the same for every user and are kept.
AMOUNT_KEY = re.compile(
    r"amount|balance|allowance|^value(?:Wei|Eth)$|^usd(?:Cents)?$|received|receive$|total$|^limitPrice$|"
    r"^pricePerSellToken$|^availableBefore$",
    re.IGNORECASE,
)
#: An amount in a sentence: digits before a token symbol ("0.01 ETH", "12.5 USDC") or after "$". Not a time
#: ("9 PM", "10 AM") or a date's day before its "T" ("2026-12-01T19:02"), which look like one.
AMOUNT_IN_TEXT = re.compile(
    r"(?<![\w.$])\d[\d,]*(?:\.\d+)?(?=\s?(?![AP]M\b|T\d)[A-Z][A-Z0-9]{1,9}\b)|(?<=\$)\d[\d,]*(?:\.\d+)?"
)
#: The page's answers to the collision questions (labels._collides): one line per saved name, all in the user's next
#: message, sent by the page's question card. "Yes": the words are the contact; "No": they are hidden as read. Never
#: shown to the model. An older chat's unnamed "No, it is not a contact." answers the first name not answered yet.
YES, NO = "Yes, it is my contact {name}.", "No, {name} is not a contact."
ANSWER = re.compile(r"Yes, it is my contact (?P<yes>.+)\.|No, (?:it|(?P<no>.+)) is not a contact\.")
#: An amount answer the same card may send with them ("By 0,001 I meant 0.001 ETH", intent layer clarifiedAmount):
#: kept for the model, which needs it, while the collision lines are taken out.
CLARIFIED = re.compile(r"By \d[\d.,]{0,30} I meant \S.{0,80}")
#: The tool whose results may hold a document's text (document_context.py).
READ_DOCUMENT = "read_document"
#: Kinds the user wrote that are hidden again where a tool result quotes them.
ECHOED = frozenset({"contact", "ens", "address", "person", "amount", "time"})
#: A document block's own markup (documents_db.text_for_model), kept around its labelled text.
DOCUMENT_MARKUP = re.compile(r'^<pdf id="[0-9a-f]{32}" trust="untrusted_document">|</pdf>$|<page n="\d+">|</page>')


#: One answer to a collision question: the saved name it names (None: an older chat's unnamed "No") and whether
#: the words mean the contact.
Answer = tuple[str | None, bool]


@dataclass
class Redacted:
    messages: list[Message]
    #: Each user message's labelled spans, oldest first (the /chat "labels").
    spans: list[list[Labelled]]
    #: Per user message: "read", or why the tagger could not read it (only code finders ran).
    tagger: list[str] = field(default_factory=list)
    #: "<CONTACT_1>" -> "Rahul": what each numbered placeholder stands for.
    values: dict[str, str] = field(default_factory=dict)
    #: The saved names to ask the user about before any model runs, in text order: the newest message has them as
    #: unanswered collisions. Empty: nothing to ask.
    questions: list[str] = field(default_factory=list)
    #: Per kind ("AMT"), the numbers someone else wrote as a placeholder in the chat (labels.reserved_numbers): no
    #: value has them, so a placeholder the model copies from what someone typed is never put back as a value.
    reserved: dict[str, set[int]] = field(default_factory=dict)

    def restore(self, text: str) -> str:
        """The text with every known numbered placeholder replaced by its value. Unknown ones stay as written."""
        return PLACEHOLDER.sub(lambda m: self.values.get(f"<{m.group(1)}>", m.group()), text)

    def restore_call(self, call: ToolCallPart) -> ToolCallPart:
        # A value goes into the JSON text as a JSON string's contents, so quotes and backslashes are escaped.
        values = {p: v.replace("\\", "\\\\").replace('"', '\\"') for p, v in self.values.items()}
        arguments = PLACEHOLDER.sub(lambda m: values.get(f"<{m.group(1)}>", m.group()), call.arguments)
        return call.model_copy(update={"arguments": _plain_amounts(_clock_dates(arguments))})


#: An ETH amount put back with its unit: a placeholder can stand for "0.01 ETH" as a document writes it.
_ETH_AMOUNT = re.compile(r"\s*(\d+(?:\.\d+)?)\s*(?:ETH|Ether)\s*", re.IGNORECASE)
_AMOUNT_ARGS = ("amount", "amountEth")


def _plain_amounts(arguments: str) -> str:
    """Tool-call arguments with each ETH amount as a plain number: "0.01 ETH" becomes "0.01" where the payment is in
    ETH (no token, or "ETH"), at any depth (propose_batch_payment's payments). A <AMT_n> the tagger read with its
    unit was put back that way, and the whole 50-payment call was refused for it (live, invoice 2041). Unchanged
    when nothing needs it.

    The unit is the asset, so it is kept as one: an `amount` it is taken from gets `"token": "ETH"` when the call names
    no token. Since #554 the page reads a bare `amount` with no asset as no asset and refuses it, and a hosted model
    that copied the amount with its unit ("<AMT_1> ETH", as the tools ask) was refused for a unit it had written
    (#588). `amountEth` names ETH itself and gets nothing."""
    try:
        args = json.loads(arguments)
    except (json.JSONDecodeError, RecursionError):
        return arguments

    def fix(value: Any) -> Any:
        if isinstance(value, list):
            return [fix(v) for v in value]
        if not isinstance(value, dict):
            return value
        out = {k: fix(v) for k, v in value.items()}
        if str(out.get("token", "ETH")).upper() == "ETH":
            for key in _AMOUNT_ARGS:
                m = _ETH_AMOUNT.fullmatch(out[key]) if isinstance(out.get(key), str) else None
                if m:
                    out[key] = m.group(1)
                    if key == "amount" and "token" not in out:
                        out["token"] = "ETH"
        return out

    fixed = fix(args)
    return arguments if fixed == args else json.dumps(fixed, ensure_ascii=False)


def _clock_dates(arguments: str) -> str:
    """Tool-call arguments with every date argument's time in 24-hour form (clock.py): a <TIME_n> put back as
    the user wrote it ("2026-12-18T8pm") becomes "2026-12-18T20:00". Unchanged when nothing needs it."""
    try:
        args = json.loads(arguments)
    except (json.JSONDecodeError, RecursionError):
        return arguments
    if not isinstance(args, dict):
        return arguments
    fixed = {k: with_clock(v) if isinstance(v, str) else v for k, v in args.items()}
    return arguments if fixed == args else json.dumps(fixed, ensure_ascii=False)


#: A plain decimal number as a tool result or the user writes it: "4321.10", "1000000".
_PLAIN_NUMBER = re.compile(r"(\d+)(?:\.(\d+))?")
#: A full wallet address, which the page and models also write shortened: "0x15d3…6A65".
_FULL_ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}")


def _forms(value: str) -> set[str]:
    """Other ways a model writes `value` in its own words: a number with thousands separators ("4,321.10"),
    without trailing zeros ("4321.1"), or rounded to fewer decimals, at least two ("1.2345" -> "1.235",
    "1.23"); an address shortened as the page shows it ("0x15d3…6A65"). An earlier answer may come from a
    model on this computer that read the real values and wrote them its own way; a hosted model's earlier
    answers came back with the exact values. A form that also means another number only hides more of an
    earlier answer, never less."""
    if _FULL_ADDRESS.fullmatch(value):
        return {f"{value[:6]}…{value[-4:]}", f"{value[:6]}...{value[-4:]}"}
    match = _PLAIN_NUMBER.fullmatch(value)
    if not match:
        return set()
    number, decimals = Decimal(value), match.group(2) or ""
    # A list, not a set: Decimal("10.50") == Decimal("10.5"), but both forms are written.
    numbers = [number, number.normalize() if decimals else number]
    numbers += [number.quantize(Decimal(1).scaleb(-places), ROUND_HALF_UP) for places in range(2, len(decimals))]
    return {form for n in numbers for form in (format(n, "f"), format(n, ",f"))} - {value}


#: A time as clock.py writes it, and where _swap looks for a value: after no word character or ".", or (a time
#: only) after a date's "T".
_HHMM = re.compile(r"\d{2}:\d{2}")
_WHOLE, _AFTER_DATE = r"(?<![\w.])", r"(?:(?<![\w.])|(?<=\d{4}-\d{2}-\d{2}T))"
#: A time the user wrote with am or pm: "9pm", "9 PM", "9:30 p.m.".
_AM_PM = re.compile(r"(\d{1,2}(?::\d{2})?)\s*([ap])\.?\s*m\.?", re.IGNORECASE)


def _time_forms(text: str) -> set[str]:
    """Other ways a time the user wrote comes back: in 24-hour form ("9pm" -> "21:00"), as restore_call puts a
    date argument back and as the tools' results write it, and with am or pm spelled another way ("9 PM" ->
    "9pm", "9 p.m."), as a model may write it in its own words."""
    forms = {hhmm} if (hhmm := clock(text)) else set()
    if m := _AM_PM.fullmatch(text.strip()):
        hour, ap = m.group(1), m.group(2).lower()
        forms |= {f"{hour}{ap}m", f"{hour} {ap}m", f"{hour}{ap}.m.", f"{hour} {ap}.m."}
    return forms - {text}


def _swap(values: dict[str, str]):
    """A function that replaces each written value (case ignored, whole values only, longest first) by its
    placeholder: "0.01" never inside "0.015" or "10.01". The other forms a model writes a value in
    (_forms) are replaced too."""
    if not values:
        return lambda text: text
    values = dict(values)
    for value, p in list(values.items()):
        for form in _forms(value):
            values.setdefault(form, p)
    keyed = {v.lower(): p for v, p in values.items()}
    # A 24-hour time may also follow a date's "T" ("2026-12-02T21:00"), as restore_call writes a date argument.
    alternatives = "|".join(
        (_AFTER_DATE if _HHMM.fullmatch(v) else _WHOLE) + re.escape(v) for v in sorted(values, key=len, reverse=True)
    )
    pattern = re.compile(rf"(?:{alternatives})(?!\w|\.\d)", re.IGNORECASE)
    return lambda text: pattern.sub(lambda m: keyed[m.group().lower()], text)


class _Chat:
    """One request's labelling: the chat's labels, what each placeholder stands for, and how each value was
    written (for the model's earlier turns and for quotes in tool results)."""

    def __init__(
        self, contacts: list[str], out: Redacted, read, private: list[str] | None = None, reserved: dict[str, set[int]] | None = None
    ) -> None:
        self.labels = ChatLabels(reserved)
        self._read = read
        self.contacts = contacts
        self.private = private or []
        self._private = private_pattern(self.private)
        self.out = out
        self.written: dict[str, str] = {}  # a value as written (or a contact's saved name) -> its placeholder
        self.echoed: dict[str, str] = {}  # what a tool result may quote back -> its placeholder or "[KIND]"
        self._full: list[str] = []  # the full addresses in the tool result being read
        #: Saved contact names in a tool result: the whole name, any spacing and case, "'s" allowed.
        self._names = {_name_words(n): n for n in contacts}
        self._contact = (
            re.compile(
                r"(?<![\w.])(?:" + "|".join(r"\s+".join(map(re.escape, n.split())) for n in sorted(contacts, key=len, reverse=True))
                + r")(?:['’]s)?(?!\w)",
                re.IGNORECASE,
            )
            if contacts
            else None
        )

    def read(self, text: str, previous: str | None = None) -> tuple[list[dict], str]:
        """The tagger's spans and "read", or no spans and why it could not read (only code finders then run).
        `previous`: the user's message before this one, which model.read_spans reads a follow-up after."""
        try:
            return self._read(text, previous), "read"
        except SpanReaderUnavailable as why:
            return [], str(why)

    def take_user(self, text: str, tagger: list[dict], answers: list[Answer] | None = None) -> str:
        """`text`: the message with the placeholders written in it already quoted (typed_placeholders)."""
        spans = self._label(text, tagger, answers)
        self.out.spans.append(spans)
        return redact(text, spans)

    def document(self, block: str) -> str:
        """A document's <pdf> block: its markup kept, its text labelled like a user message, in pieces the span
        reader can read. A document asks the user nothing: a saved name read as something else there stays hidden."""
        out, last = [], 0
        for tag in DOCUMENT_MARKUP.finditer(block):
            out += [self._document_text(block[last : tag.start()]), tag.group()]
            last = tag.end()
        return "".join([*out, self._document_text(block[last:])])

    def _document_text(self, text: str) -> str:
        out = []
        for piece in _pieces(text, MAX_CHARS):
            asked = self.labels.collisions
            out.append(redact(piece, self._label(piece, self.read(piece)[0])))
            self.labels.collisions = asked
        return "".join(out)

    def _label(self, text: str, tagger: list[dict], answers: list[Answer] | None = None) -> list[Labelled]:
        """The text's labelled spans, each value noted so it is put back and hidden again where it is quoted."""
        # A quoted placeholder someone typed ('"AMT_1"') stays readable: the tagger read one as a reason, and hidden,
        # "send asha [REASON] too" read as the same amount again (Haiku, 2026-12-05, ph-amount-reuse).
        quoted = [m.span() for m in QUOTED_PLACEHOLDER.finditer(text)]
        tagger = [s for s in tagger if not any(s["start"] < end and start < s["end"] for start, end in quoted)]
        spans = self.labels.label(text, self.contacts, tagger, answers, self.private)
        for s in spans:
            p = placeholder(s)
            if s.kind in USED:
                self.out.values.setdefault(p, s.contact or s.text)
                self.written.setdefault(s.text, p)
                if s.contact:
                    self.written.setdefault(s.contact, p)
            if s.kind in ECHOED or s.kind not in USED:
                self.echoed.setdefault(s.text, p)
            if s.kind == "time":
                for form in _time_forms(s.text):
                    self.written.setdefault(form, p)
                    self.echoed.setdefault(form, p)
        return spans

    def numbered(self, kind: str, key: str, value: str) -> str:
        """The placeholder of a value found in a tool result, noted so it is put back and swapped like the rest."""
        label = self.labels.value_label(kind, key)
        p = f"<{USED[kind]}_{label.rsplit('_', 1)[1]}>"
        self.out.values.setdefault(p, value)
        self.written.setdefault(value, p)
        return p

    # --- tool results ---------------------------------------------------------------------------------

    def tool_result(self, content: str, document: bool = False) -> str:
        """The result with its identifying values hidden. `document`: a read_document result, whose <pdf> blocks
        (the document's own text) are labelled like a user message (document)."""
        content = typed_placeholders(content)  # a pasted, quoted or document "<AMT_1>" is text, never a value
        self._full = ADDRESS_IN_TEXT.findall(content)  # for shortened ones written before their full address
        if not document:
            return self._result(content)
        out, last = [], 0
        for block in DOCUMENT_BLOCK.finditer(content):
            out += [self._piece(content[last : block.start()]), self.document(block.group())]
            last = block.end()
        return "".join([*out, self._piece(content[last:])])

    def _piece(self, text: str) -> str:
        """Text around a document block: its JSON or notes hidden like a whole result, its line breaks kept."""
        core = text.strip()
        if not core:
            return text
        start = text.index(core)
        return text[:start] + self._result(core) + text[start + len(core) :]

    def _result(self, content: str) -> str:
        try:
            value = json.loads(content)
        except ValueError:
            return self._text(content, set())
        public: set[str] = set()
        _collect_public(value, public, inside=False)
        return json.dumps(self._value(value, None, public), ensure_ascii=False)

    def _value(self, value: Any, key: str | None, public: set[str]) -> Any:
        if isinstance(value, dict):
            return {k: self._field(value, k, v, key, public) for k, v in value.items()}
        if isinstance(value, list):
            return [self._value(v, key, public) for v in value]
        if isinstance(value, str):
            return self._text(value, public)
        return value

    def _field(self, parent: dict, key: str, value: Any, parent_key: str | None, public: set[str]) -> Any:
        if AMOUNT_KEY.search(key) and isinstance(value, str | int | float) and not isinstance(value, bool):
            return self.numbered("amount", amount_key(str(value)), str(value))
        if key == "data" and parent_key == "preview":
            return "[CALL_DATA]"  # call data holds the recipient's address without its 0x
        if key in HASH_KEYS:
            return self._each(value, lambda h: self.numbered("tx", h.lower(), h))
        if key == "orderId":
            return self._each(value, lambda o: self.numbered("order", o.lower(), o))
        return self._value(value, key, public)

    @staticmethod
    def _each(value: Any, hide) -> Any:
        if isinstance(value, str):
            return hide(value)
        if isinstance(value, list):
            return [hide(v) if isinstance(v, str) else v for v in value]
        return value

    def _text(self, text: str, public: set[str]) -> str:
        """A string of a tool result with its identifying values hidden."""

        def address(m: re.Match[str]) -> str:
            a = m.group()
            return a if a.lower() in public else self.numbered("address", a.lower(), a)

        text = ADDRESS_IN_TEXT.sub(address, text)
        text = SHORT_ADDRESS.sub(self._short, text)
        text = AMOUNT_IN_TEXT.sub(lambda m: self.numbered("amount", amount_key(m.group()), m.group()), text)
        text = ENS_IN_TEXT.sub(lambda m: self.numbered("ens", m.group(), m.group()), text)
        if self._contact is not None:
            text = self._contact.sub(self._contact_name, text)
        return self.hide_private(_swap(self.echoed)(text))

    def hide_private(self, text: str) -> str:
        """The text with the user's always-private words hidden, wherever they are and whoever wrote them."""
        return self._private.sub("[PRIVATE]", text) if self._private else text

    def _contact_name(self, m: re.Match[str]) -> str:
        words = _name_words(m.group())  # name_key drops the "'s"
        name = self._names.get(words)
        return self.numbered("contact", words, name) if name else m.group()

    def _short(self, m: re.Match[str]) -> str:
        """A shortened address: the placeholder of the full address it shortens when the chat has it."""
        short = m.group().lower()
        known = [v for p, v in self.out.values.items() if p.startswith("<ADDRESS_")]
        for full in [*known, *self._full]:
            if len(full) == 42 and f"{full[:6]}…{full[-4:]}".lower() == short:
                return self.numbered("address", full.lower(), full)
        return self.numbered("address", short, m.group())


def _pieces(text: str, size: int) -> list[str]:
    """The text in pieces of at most `size` characters, cut after a line break where one is close enough."""
    out = []
    while len(text) > size:
        cut = text.rfind("\n", size // 2, size) + 1 or size
        out.append(text[:cut])
        text = text[cut:]
    return [*out, text] if text else out


def _name_words(name: str) -> str:
    """A contact's key, exactly as labels.py keys a contact."""
    return " ".join(name_key(name).split())


def _collect_public(value: Any, public: set[str], inside: bool) -> None:
    """Every address under a PUBLIC_KEYS key, and an account's delegatedTo when it is MetaMask's own smart
    account contract (metamaskSmartAccount), which thousands of accounts share."""
    if isinstance(value, dict):
        for k, v in value.items():
            here = inside or k in PUBLIC_KEYS or (k == "delegatedTo" and value.get("metamaskSmartAccount") is True)
            _collect_public(v, public, here)
    elif isinstance(value, list):
        for v in value:
            _collect_public(v, public, inside)
    elif isinstance(value, str) and inside:
        public.update(a.lower() for a in ADDRESS_IN_TEXT.findall(value))


def redact_chat(messages: list[Message], contacts: list[str], read, private: list[str] | None = None) -> Redacted:
    """The chat as a hosted model should read it. `read` is model.read_spans (or a stand-in); when it cannot
    read, only ENS names, wallet addresses, contacts and the `private` words are hidden in the user's messages.
    `private`: the words the user listed in Settings as always private (private_words_db.py)."""
    reserved = reserved_numbers([_all_text(m) for m in messages])
    out = Redacted(messages=[], spans=[], reserved={USED[k]: n for k, n in reserved.items()})
    chat = _Chat(contacts, out, read, private, reserved)
    answers = _answers(messages)
    called: dict[str, str] = {}  # tool call id -> tool name, for the results that follow
    previous: str | None = None  # the user's last message read, as written: a follow-up is read after it
    for i, message in enumerate(messages):
        if message.role == "assistant":
            called |= {p.id: p.name for p in message.parts if isinstance(p, ToolCallPart)}
        if message.role == "user":
            if i in answers["skip"]:
                continue  # only answers: they decide how the message before it is read
            # An amount answer sent with them stays, without them. A placeholder the user wrote is quoted text.
            text = typed_placeholders(answers["rest"].get(i, message.text))
            tagger, status = chat.read(text, previous)
            previous = text
            out.tagger.append(status)
            out.messages.append(Message.user(chat.take_user(text, tagger, answers["to"].get(i))))
            # Only the newest message asks: an older one never answered is read as "No".
            if all(j in answers["skip"] for j in range(i + 1, len(messages))):
                out.questions = list(chat.labels.collisions)
        elif message.role == "tool":
            parts = [
                p.model_copy(update={"content": chat.tool_result(p.content, called.get(p.tool_call_id) == READ_DOCUMENT)})
                if isinstance(p, ToolResultPart) else p
                for p in message.parts
            ]  # fmt: skip
            out.messages.append(message.model_copy(update={"parts": parts}))
        else:
            out.messages.append(message)
    swap = _swap(chat.written)
    out.messages = [_swapped(m, lambda text: chat.hide_private(swap(text))) if m.role == "assistant" else m for m in out.messages]
    return out


def _all_text(message: Message) -> str:
    """Everything written in a message: its text, tool call arguments and tool results."""
    out = []
    for p in message.parts:
        if isinstance(p, TextPart):
            out.append(p.text)
        elif isinstance(p, ToolCallPart):
            out.append(p.arguments)
        elif isinstance(p, ToolResultPart):
            out.append(p.content)
    return "\n".join(out)


def answer_indexes(messages: list[Message]) -> set[int]:
    """The user messages that answer a collision question: never shown to the model."""
    return _answers(messages)["skip"]


def _answers(messages: list[Message]) -> dict:
    """The user messages that answer collision questions and, per earlier user message, what they said ("to": index ->
    [(name or None, meant), ...]). An answer belongs to the user message before it. "skip": messages that are only
    answers; "rest": a message's amount lines, sent with its answers, which the model still reads."""
    skip: set[int] = set()
    to: dict[int, list[Answer]] = {}
    rest: dict[int, str] = {}
    asked = None
    for i, m in enumerate(messages):
        if m.role != "user":
            asked = None  # a model turn in between: a later message is not an answer
            continue
        lines = [line.strip() for line in m.text.strip().splitlines() if line.strip()]
        said = [a for a in map(ANSWER.fullmatch, lines) if a]
        if asked is None or not said or len(said) + sum(1 for x in lines if CLARIFIED.fullmatch(x)) != len(lines):
            asked = i
            continue
        to.setdefault(asked, []).extend((a["yes"] or a["no"], a["yes"] is not None) for a in said)
        kept = [x for x in lines if not ANSWER.fullmatch(x)]
        if kept:
            rest[i] = "\n".join(kept)
        else:
            skip.add(i)
    return {"skip": skip, "to": to, "rest": rest}


def _swapped(message: Message, swap) -> Message:
    """An earlier assistant turn with the values it was given back swapped for their placeholders again."""
    parts = []
    for p in message.parts:
        if isinstance(p, TextPart):
            p = p.model_copy(update={"text": swap(p.text)})
        elif isinstance(p, ToolCallPart):
            p = p.model_copy(update={"arguments": swap(p.arguments)})
        parts.append(p)
    return message.model_copy(update={"parts": parts})
