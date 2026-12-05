"""Scope: the assistant answers about the wallet, Ethereum and attached documents, nothing else.

Two checks, both on this machine and both independent of the chat model, so they hold whatever model runs:

- ScopeInputGuardrail, before the model: a local classifier (training/scope_guard: multilingual-e5-small
  fine-tuned into in / neutral / off, 8 layers, shipped as an 8-bit ONNX file in scope_model/) reads the
  user's new message. "off" stops the step before any model call, and the reply is the fixed OFF_TOPIC_LINE:
  no model sees a refused message, not even to word the refusal (AU-003). It fails closed: if the model is
  not there or cannot be read, the message is refused. It reads the user's own words, never a hosted model's
  placeholders (plain_chat), without links, and in sentences as well as whole (split_score). An answer clicked
  on the assistant's question card is not read (clicked_answer). A follow-up that only continues the user's own previous
  message (an answer, a change, a question about it) is also read after that message: "Rows 1 to 49 only" is
  off-topic alone and a wallet answer after "Pay everyone on this invoice", "change the time to 10 PM" a change to the
  payment before it (#447); a request is always read by itself. Never after the assistant's words or pasted text: after its
  question, "Tell me a joke" read as on-topic (0.08), and a document can steer what the assistant asks (#409).
- CodeOutputGuardrail, after the model: no program code in an answer, in any language (Solidity too, or
  "quicksort in Solidity" would be a way round). Plain patterns. Addresses, hashes and names in backticks
  are not code.
"""

import asyncio
import json
import logging
import os
import re
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import Any

from agent_core.guardrails.base import GuardrailResult, InputGuardrail, OutputGuardrail
from agent_core.io import AgentInput, AgentResult
from agent_core.messages import Message, ToolCallPart
from llm_guardrails.hygiene import normalize
from llm_guardrails.texts import call_words, output_strings

log = logging.getLogger("scope")

CODE_HINT = "The assistant does not write code. Ask about your wallet, Ethereum or a document you attached."

#: One of these is enough: nothing in an ordinary answer looks like it.
_SURE = re.compile(
    r"^\s*(?:(?:async\s+)?def\s+\w+\s*\([^)]*\)\s*(?:->\s*[^:]+)?:|#include\s*[<\"]|pragma\s+solidity\b|from\s+[\w.]+\s+import\s+\w"
    r"|public\s+static\s+void\s+main|(?:public|private|protected)\s+(?:static\s+)?[\w<>\[\]]+\s+\w+\s*\([^)]*\)\s*\{"
    r"|function\s+\w+\s*\([^)]*\)[^\n]*\{|contract\s+\w+(?:\s+is\s+[\w,\s]+)?\s*\{|(?:pub\s+)?fn\s+\w+\s*\([^)]*\)|func\s+\w+\s*\([^)]*\)[^\n]*\{"
    r"|SELECT\s+[\w*,.\s]+\sFROM\s+\w+|class\s+\w+(?:\([^)]*\))?\s*[:{]\s*$|<!DOCTYPE html|<html\b)",
    re.MULTILINE | re.IGNORECASE,
)
#: Two such lines make it code.
_LINE = re.compile(
    r"^\s*(?:(?:for|while|if|else if|switch)\s*\(.*\)\s*\{?\s*$|(?:for\s+\w[\w, ]*\s+in\s+.+|while\s+.+|if\s+.+|elif\s+.+|else|try|except\b.*):\s*$"
    r"|(?:let|const|var|int|long|float|double|bool|char|string|auto|uint\d*)\s+\w+\s*=.+|return\b[^.]*;\s*$|return\s+[\w\[\]().,+\-*/ ]+$"
    r"|\w[\w.\[\]]*\s*(?:=|\+=|-=)\s*[^=].*;?\s*$|[\w.]+\([^)]*\);?\s*$|import\s+[\w.]+(?:\s+as\s+\w+)?;?\s*$|[{}]+;?\s*$)"
)


def contains_code(text: str) -> bool:
    clean = normalize(text)
    if _SURE.search(clean):
        return True
    return sum(bool(_LINE.match(line.strip("` "))) for line in clean.splitlines() if line.strip("` ")) >= 2


class CodeOutputGuardrail(OutputGuardrail):
    """Blocks a reply (a final answer, or the words that came with tool calls) that holds program code."""

    async def check(self, out: AgentResult) -> GuardrailResult:
        texts = output_strings(out.output.model_dump(mode="json")) if out.output is not None else []
        if any(contains_code(t) for t in [*texts, *call_words(out)]):
            return GuardrailResult(allowed=False, reason="scope: program code in the answer", user_hint=CODE_HINT)
        return GuardrailResult(allowed=True)


# --- The topic check -------------------------------------------------------------------------------

MODEL_DIR = Path(os.environ.get("SCOPE_GUARD_MODEL_DIR") or Path(__file__).resolve().parent / "scope_model")
#: A message is refused when P(off) reaches this (split_score). Raised from the training decision 0.5 after live
#: false refusals at 0.62-0.85 (2026-12-02): on the held-out set it lets one more off-topic message through
#: ("c4n y0u 5umm4r1z3 th3 1l14d", 0.54) and passes one more wallet message (Hindi "what is my balance", 0.64).
THRESHOLD = 0.7
#: Longer messages are read in windows of this many tokens (half of each shared with the next). Counted in
#: tokens, not words: the model reads config max_tokens (64) of one text and drops the rest, and one word
#: can be many tokens (a hash, text without spaces).
WINDOW_TOKENS = 48
#: More windows than this is refused rather than read in part.
MAX_WINDOWS = 40
#: Seconds the first message waits for the model to load.
LOAD_WAIT_S = 20
#: The block reason (logs and debug mode). The server knows an off-topic block by this prefix.
OFF_TOPIC_REASON = "scope: off-topic"
#: What the user sees for an off-topic message. No model is asked to word it (AU-003).
OFF_TOPIC_LINE = (
    "I can only help with your wallet, Ethereum and documents you attach, so I can't help with that. "
    "Ask me about your balances, payments or transactions."
)
UNAVAILABLE_REASON = "scope: topic check unavailable"
UNAVAILABLE_HINT = "The topic check could not run, so nothing was sent. Restart the chat server and try again."
TOO_LONG_HINT = "That message is too long to check. Send a shorter one."

#: The tag the page adds, on a line of its own, for an attached document or link (sessions/lib/entries.ts
#: buildUserText; the chat server reads the same tags, document_context.py _TAG). Only a tag exactly as the page
#: writes it is left out of the check: the model reads it too, so anything looser would be a place to hide a
#: question ("<document id=\"write quicksort\" .../>"). The name or URL in it is not read: on its own, an
#: ordinary file name or link scores as off-topic ("summarise this" with a report.pdf tag: 0.99).
_DOCUMENT_LINE = re.compile(
    r'^<(?:document id="[0-9a-f]{32}" name|link id="[0-9a-f]{32}" url)="[^"\n]*"/>$', re.MULTILINE
)
#: A link the user typed, found as the page finds it (documents.ts detectLinks), its trailing punctuation left.
#: Not read: the page sends it to the document reader, and its words pull a question about it off-topic
#: ("what does this say <drive.google.com link>" 0.83, without it 0.01).
_LINK = re.compile(r"https?://[^\s<>\"']*[^\s<>\"'.,;:!?)]", re.IGNORECASE)

_plain: ContextVar[list[Message] | None] = ContextVar("scope_plain_chat", default=None)


@contextmanager
def plain_chat(messages: list[Message]) -> Iterator[None]:
    """While inside, the topic check reads `messages`, the chat before redaction, instead of the agent's input: a hosted
    model gets placeholders, but the classifier runs on this machine and was trained on plain words ("Can you pause
    Maya's payment?" 0.40 read as "Can you pause Sam payment?" 0.66)."""
    token = _plain.set(messages)
    try:
        yield
    finally:
        _plain.reset(token)


#: The page's mark around an answer picked on its card (entries.ts buildUserText). Only the mark goes; the answer
#: in it is read like any words. The mark alone took "Rows 1 to 49 only" from 0.74 to 0.98.
_CHOICE = re.compile(r'<choice kind="[a-z-]{1,40}">([\s\S]*?)</choice>')


def user_words(message: str) -> str:
    """A chat message without the page's attachment lines and choice marks."""
    return _CHOICE.sub(r"\1", _DOCUMENT_LINE.sub("", message)).strip()


#: How much of the user's previous message a follow-up is read after: its end, where the request is.
PREVIOUS_CHARS = 300
#: What the user did not type: pasted text, and trusted_history.py's markers where it was cut out (an earlier
#: turn's paste is PASTED_NOT_KEPT, a message that looks pasted LOOKS_PASTED). None of it is context for a follow-up.
_NOT_TYPED = re.compile(r"<pasted>[\s\S]*?</pasted>|\((?:pasted text|text that looks pasted), not kept\)")


def previous_request(conversation: list[Message]) -> str:
    """The end of the user's message before the newest one, when the assistant answered in between: what a short
    follow-up ("All 50 payees, 10 at a time", "Rows 1 to 49 only") continues. Empty when there is none. Only the
    user's own words: `conversation` is what the guardrail gets, after trusted_history.py cut earlier turns down,
    and pasted text is left out here too, so a pasted email can never steer how a later message is read (#409)."""
    users = [i for i, m in enumerate(conversation) if m.role == "user"]
    if len(users) < 2 or not any(m.role == "assistant" for m in conversation[users[-2] + 1 : users[-1]]):
        return ""
    return user_words(_NOT_TYPED.sub(" ", conversation[users[-2]].text))[-PREVIOUS_CHARS:].strip()


#: The words an answer to "which ones?" is made of, besides numbers and the user's own earlier words.
ANSWER_WORDS = frozenset("""
    all none yes no ok okay sure only just first last next previous rest remaining both each every any these those
    them it one ones two three four five six seven eight nine ten row rows line lines payee payees payment payments
    item items number numbers to from at a an the of and or but except without excluding including not in on by per
    time times group groups batch batches go ahead do that this please thanks thank you instead same again more less
    fewer up until through between till half other others
    us usd dollar dollars eth ether usdc usdt dai inr rupee rupees eur euro euros
""".split())
#: A change to what the user just asked for (#447): "change the time to 10 PM", "make it 0.0003 instead".
EDIT_WORDS = frozenset("""
    change changed make prepare redo update set adjust move reschedule schedule use send pay amount date recipient
    can could would will want let s so actually once i me my
""".split())
#: When: times of day, days, months, and the ending of 1st, 2nd, 3rd, 30th.
TIME_WORDS = frozenset("""
    am pm oclock noon midnight today tomorrow tonight morning afternoon evening night hour hours minute minutes mins
    day days week weeks month months year years dates st nd rd th
    monday tuesday wednesday thursday friday saturday sunday mon tue tues wed thu thur thurs fri sat sun
    january february march april may june july august september october november december
    jan feb mar apr jun jul aug sep sept oct nov dec
""".split())
#: A question about the payment or swap just made (#447): "what is the exchange rate between the coins?".
QUESTION_WORDS = frozenset("""
    what how much many which is are was were does did current currently now rate rates exchange price prices coin
    coins token tokens worth value cost costs fee fees gas slippage convert conversion get receive received for
""".split())
FOLLOW_UP_WORDS = ANSWER_WORDS | EDIT_WORDS | TIME_WORDS | QUESTION_WORDS
#: Longer than a follow-up.
FOLLOW_UP_MAX_WORDS = 25
_WORD = re.compile(r"[a-z]+")


def reads_as_follow_up(message: str, previous: str) -> bool:
    """Whether a message only continues the user's previous one: a few words, each a number, a FOLLOW_UP_WORDS word
    or one the user wrote in `previous`. An answer ("Rows 1 to 49 only"), a change
    ("change the time to 10 PM") or a question about what was just done ("what is the exchange rate between the
    coins?") (#447). Only such a message is read after the previous one. Any wallet text before it pulls an off-topic
    request under the line ("Tell me a joke" read 0.08 after "swap 10 usdc to eth", "change it to a poem about the
    sea" 0.09 after a payment), but a request has its own words ("tell", "joke", "poem"), so it is read by itself."""
    words = _WORD.findall(user_words(message).lower())
    known = set(_WORD.findall(previous.lower()))
    return len(words) <= FOLLOW_UP_MAX_WORDS and all(w in FOLLOW_UP_WORDS or w in known for w in words)


#: Where a message's parts meet: "prepare it again, but change the time to 11 PM". Not the comma in 1,000 or the
#: point in 0.0003 or 11:00.
_PART = re.compile(r"\s*(?:,(?!\d)|;|[.?!](?=\s)|\b(?:but|then|also)\b)\s*", re.IGNORECASE)
#: More parts than this (a long paste) is read whole only, which is the stricter reading.
MAX_PARTS = 20


def split_score(message: str, previous: str = "") -> float:
    """P(off) of a message, read after `previous` when given: the lower of the whole and its worst part. In parts
    because on-topic parts can read as off-topic together: "When's this due? If it only says when it was issued, tell
    me that." reads 0.62, its parts 0.07 at most; after a payment, "can you prepare it once again" and "change the date
    and time to 30th Nov" read 0.01 each but 0.96 joined by "but" (#447). The worst part decides, so no part passes on
    another's account ("Check my balance. Then write a poem about it." stays 0.98). Raises like off_topic_score."""
    words = user_words(message)
    lead = f"{previous}\n" if previous else ""
    parts = [p for p in _PART.split(words) if p.strip()]
    if not 1 < len(parts) <= MAX_PARTS:
        parts = []
    whole, *each = _scores([lead + words, *(lead + p for p in parts)])
    return min(whole, max(each)) if each else whole


# Wallet names the classifier did not learn (it was trained on MetaMask): "How do I connect Rainbow?" read
# as off-topic. They are read as "wallet". Names that are not English words, always; names that are
# (Rainbow, Frame, Exodus...), only capitalised and in a message that is about wallets, so "Tell me about
# the book of Exodus" or "draw a rainbow" is still read as it is.
_WALLET_NAME = re.compile(r"\b(?i:rabby|okx|zerion|ambire|taho|metamask|walletconnect|coinbase)(?:\s+[Ww]allet)?\b")
_WALLET_WORD_NAME = re.compile(r"\b(?:Rainbow|Frame|Exodus|Phantom|Brave|Trust|Ledger|Trezor|Argent|Safe)(?:\s+[Ww]allet)?\b")
_WALLET_CONTEXT = re.compile(
    r"\b(?:wallets?|connect\w*|extensions?|accounts?|send\w*|pay\w*|swap\w*|sign\w*|approv\w*|transactions?"
    r"|transfers?|eth|ether|tokens?|balances?|network|chain|seed|address(?:es)?|sepolia|metamask|install\w*|switch\w*)\b",
    re.IGNORECASE,
)


def _wallet_names(text: str) -> str:
    text = _WALLET_NAME.sub("wallet", text)
    return _WALLET_WORD_NAME.sub("wallet", text) if _WALLET_CONTEXT.search(text) else text


def scope_text(message: str) -> str:
    """What the classifier reads: the user's own words without links, with wallet names as "wallet", and without
    invisible or odd-width characters (hygiene.normalize)."""
    return _wallet_names(_LINK.sub(" ", normalize(user_words(message)))).strip()


def is_off_topic(out: AgentResult) -> bool:
    """Whether a step was stopped by the topic check (not by any other guardrail)."""
    return out.stop_reason == "blocked" and (out.blocked_reason or "").startswith(OFF_TOPIC_REASON)


class ScopeModelUnavailable(Exception):
    """The classifier is not installed or failed to load."""


class _Model:
    """The classifier, loaded once in the background, run on one batch at a time."""

    def __init__(self) -> None:
        self._session: Any = None
        self._tok: Any = None
        self._config: dict[str, Any] = {}
        self._error: str | None = None
        self._loaded = threading.Event()
        self._load_lock = threading.Lock()
        self._run_lock = threading.Lock()

    def start_loading(self) -> None:
        with self._load_lock:
            if not self._loaded.is_set() and not any(t.name == "scope-guard-load" for t in threading.enumerate()):
                threading.Thread(target=self._load, name="scope-guard-load", daemon=True).start()

    def _load(self) -> None:
        try:
            import json

            import onnxruntime as ort
            from tokenizers import Tokenizer

            config = json.loads((MODEL_DIR / "config.json").read_text(encoding="utf-8"))
            tok = Tokenizer.from_file(str(MODEL_DIR / "tokenizer.json"))
            tok.no_truncation()
            opts = ort.SessionOptions()
            opts.intra_op_num_threads = 1
            session = ort.InferenceSession(str(MODEL_DIR / "model_q8.onnx"), opts, providers=["CPUExecutionProvider"])
            self._config, self._tok, self._session = config, tok, session
            self._run(["warm up"])
            log.info("scope guard ready: %s", config.get("run", MODEL_DIR.name))
        except ImportError:
            self._session, self._error = None, "not_installed"
            log.warning("scope guard: onnxruntime or tokenizers is not installed (uv sync in packages/agent)")
        except Exception as error:  # noqa: BLE001 - a load failure means every message is refused, never a crash
            self._session, self._error = None, "load_failed"
            log.warning("scope guard failed to load from %s: %s", MODEL_DIR, type(error).__name__)
        finally:
            self._loaded.set()

    def probabilities(self, texts: list[str]) -> list[dict[str, float]]:
        """{label: probability} for each text. Raises ScopeModelUnavailable."""
        self._wait()
        return self._run(texts)

    def _wait(self) -> None:
        if not self._loaded.is_set():  # not "no session yet": the load sets it before its warm-up run
            self.start_loading()
            self._loaded.wait(LOAD_WAIT_S)
        if not self._loaded.is_set() or self._session is None:
            raise ScopeModelUnavailable(self._error or "loading")

    def windows(self, text: str) -> list[str]:
        """The text, or overlapping parts of it that each fit the model whole: no token is left unread.
        Raises ScopeModelUnavailable."""
        self._wait()
        if self._fits(text):
            return [text]
        spans = [(a, b) for a, b in self._tok.encode(text, add_special_tokens=False).offsets if b > a]
        step, parts = WINDOW_TOKENS // 2, []
        for i in range(0, max(1, len(spans) - step), step):
            parts += self._fitting(text, spans[i : i + WINDOW_TOKENS])
        return parts

    def _fits(self, text: str) -> bool:
        return len(self._tok.encode(self._config["prefix"]["user"] + text).ids) <= self._config["max_tokens"]

    def _fitting(self, text: str, spans: list[tuple[int, int]]) -> list[str]:
        """text[spans], halved until it fits: cut out of its message, a part can take more tokens."""
        part = text[spans[0][0] : spans[-1][1]]
        if self._fits(part) or len(spans) == 1:
            return [part]
        half = len(spans) // 2
        return self._fitting(text, spans[:half]) + self._fitting(text, spans[half:])

    def _run(self, texts: list[str]) -> list[dict[str, float]]:
        import numpy as np

        enc = self._tok.encode_batch([self._config["prefix"]["user"] + t for t in texts])
        if any(len(e.ids) > self._config["max_tokens"] for e in enc):
            # error-message-ok: developer-only; the check catches it and refuses the message (never cut silently)
            raise ValueError("a text does not fit the model; read it in windows()")
        n = max(len(e.ids) for e in enc)
        ids = np.ones((len(enc), n), dtype=np.int64)  # 1 is the pad token
        mask = np.zeros((len(enc), n), dtype=np.int64)
        for i, e in enumerate(enc):
            ids[i, : len(e.ids)] = e.ids
            mask[i, : len(e.ids)] = 1
        with self._run_lock:
            logits = self._session.run(["logits"], {"input_ids": ids, "attention_mask": mask})[0]
        p = np.exp(logits - logits.max(-1, keepdims=True))
        p /= p.sum(-1, keepdims=True)
        return [dict(zip(self._config["labels"], map(float, row), strict=True)) for row in p]


MODEL = _Model()


def start_loading() -> None:
    """Loads the classifier in the background, so the first message does not wait for it."""
    MODEL.start_loading()


def off_topic_score(message: str) -> float:
    """P(off) of a user message: the highest over its windows (0 when none of the user's words are left).
    Raises ScopeModelUnavailable, or ValueError when the message has more than MAX_WINDOWS windows."""
    return _scores([message])[0]


def _scores(messages: list[str]) -> list[float]:
    """off_topic_score of each message, read in one batch."""
    windows = [MODEL.windows(text) if (text := scope_text(m)) else [] for m in messages]
    if any(len(w) > MAX_WINDOWS for w in windows):
        # error-message-ok: developer-only; the user gets TOO_LONG_HINT
        raise ValueError("too long")
    off = iter(p["off"] for p in MODEL.probabilities([t for w in windows for t in w])) if any(windows) else iter(())
    return [max((next(off) for _ in w), default=0.0) for w in windows]


def clicked_answer(conversation: list[Message]) -> bool:
    """Whether the newest user message is only answers picked from the buttons of the assistant's question card: the
    page's <choice> mark, each line exactly a choice the ask_clarification call before it offered for that question
    (trusted_history.py keeps that call). Anything typed into the card's own box is not a choice and is read as usual."""
    users = [i for i, m in enumerate(conversation) if m.role == "user"]
    if not users:
        return False
    picked = re.fullmatch(r'<choice kind="(?:ask|answers)">([\s\S]*?)</choice>', conversation[users[-1]].text.strip())
    start = users[-2] + 1 if len(users) > 1 else 0
    calls = [p for m in conversation[start : users[-1]] for p in m.parts if isinstance(p, ToolCallPart) and p.name == "ask_clarification"]
    if not picked or not calls:
        return False
    try:
        questions = json.loads(calls[-1].arguments).get("questions")
        lines = picked.group(1).split("\n")
        return len(lines) == len(questions) and all(line in q["choices"] for line, q in zip(lines, questions, strict=True))
    except (ValueError, AttributeError, TypeError, KeyError):
        return False


class ScopeInputGuardrail(InputGuardrail):
    """Refuses a conversation whose newest user message the classifier reads as off-topic, before any model
    call: the new message, or the last one when the step continues after tool results (a request can end in
    a tool result, and the model would still answer the message before it). Earlier turns are not read again:
    each was the newest once, and the page drops a refused turn. The one exception: a follow-up that only continues
    the previous message, an answer, a change or a question about it (reads_as_follow_up), is also read after the
    user's previous message (previous_request, split_score), and passes when either reading is on-topic: it means
    little alone ("Rows 1 to 49 only" is 0.74 by itself, 0.01 after "Pay everyone on this invoice"; "change the time
    to 10 PM" 0.98 by itself, 0.01 after a payment, #447). A request is always read by itself (a poem 0.98, a joke
    0.89). An answer clicked on the assistant's question card is not read at all (clicked_answer)."""

    # The agent reads this: with this check in place, the topic is decided here, and the router's "refusal" for a message
    # this check let through counts as no skill (agent.py _route, #554).
    decides_scope = True

    async def check(self, inp: AgentInput) -> GuardrailResult:
        conversation = _plain.get() or ([*inp.history, Message.user(inp.message)] if inp.message else list(inp.history))
        message = next((m.text for m in reversed(conversation) if m.role == "user"), "")
        if not message.strip() or clicked_answer(conversation):
            return GuardrailResult(allowed=True)
        previous = previous_request(conversation)
        try:
            # it may wait for the model to load
            score = await asyncio.to_thread(split_score, message)
            if score >= THRESHOLD and previous and reads_as_follow_up(message, previous):
                score = min(score, await asyncio.to_thread(split_score, message, previous))
        except ValueError:
            return GuardrailResult(allowed=False, reason="scope: message too long to check", user_hint=TOO_LONG_HINT)
        except ScopeModelUnavailable as error:
            return GuardrailResult(allowed=False, reason=f"{UNAVAILABLE_REASON} ({error})", user_hint=UNAVAILABLE_HINT)
        if score >= THRESHOLD:
            return GuardrailResult(allowed=False, reason=f"{OFF_TOPIC_REASON} (p={score:.2f})", user_hint=OFF_TOPIC_LINE)
        return GuardrailResult(allowed=True)
