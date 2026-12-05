"""The span tagger: a local model that runs in the caller's process and never sends anything.

read_spans: a token tagger fine-tuned from newmean-ai/pii-large (training/span_tagger on feat/span-tagger-nym, then
feat/span-tagger-ops: pii-large -> b123-aug05 -> time-b12345-aug05 -> d-b67-r30-aug05 -> d-b678-r30-aug05), as an
8-bit ONNX file run with ONNX Runtime
(training/span_tagger/quantize.py: weights in 8 bits, computed in int8). Per token it tags BIO labels with the
"O" logit raised by O_BIAS (sensitivity 2.5), and spans are widened to whole words. It finds people, reasons,
amounts, exact clock times, e-mails, phone numbers, house and street addresses, bank account and card numbers,
links and usernames (SPAN_TYPES), on one CPU thread in about 0.01-0.02 s per message. d-b67-r30-aug05 (batches
b6 and b7 with 30% of the earlier ones) taught it phone, account and card digits apart from amounts and times:
on the held-out contact test (privacy eval held/contact_test_cases.jsonl on feat/span-tagger-nym) address
F1 0.49 -> 0.91, phone 0.90 -> 0.94, bank/card 0.77 -> 0.87, amount 0.84 -> 0.92 and time 0.46 -> 0.97 against
time-b12345-aug05, with innocent llm_evals messages over-masked 82 -> 49 of 1,409.
The last fine-tune (d-b678-r30-aug05: batch b8 with 30% of b1-b7, from d-b67-r30-aug05) taught it operations
and comparisons on amounts and number words however they are spelled: only the amount an operation starts from
is an amount ("half of [1] eth", "[50] usdc ka 10%", "can I afford [2] eth"), never the fraction, percent,
multiplier or head count, and "twenty eigt" is one amount. Scored 8-bit through this reader against
d-b67-r30-aug05 (training/span_tagger/eval_dropin.sh on feat/span-tagger-ops), amounts fully hidden went
214 -> 233 of 281 on the held-out ops test and 31 -> 49 of 67 on the second one, and equal or more on every
older set. The price: people fully hidden on the older sets went down by 2 net (lost "Lucky" in "Give Lucky 10
USDC", "malik bhaiya" and "pavel" next to a phone number; gained one), and innocent llm_evals messages with a
person or reason span went 98 -> 102 of 1,409. It still reads a fraction with no number ("half an eth") as an
amount, though the rule says it is none (labels.values_only drops that span, so it stays visible). Known miss:
in a message with a second request, "a third of 3 eth" or "one third of 3 eth" can leave the 3 untagged ("pay a
third of 3 eth to rahul and 50 usdc to mom"), which d-b67 hid; its training data had one operation per message.
What it returns is the tagger's own reading, plus what further readings of the same message add where the tagger
reads poorly (read_spans: up to five more): no code rule ever removes a span it read.

The tagger ships in git, in span_reader/tagger/ (MODEL_PATH; about 26 MB): model_q8.onnx with its
config.json and tokenizer.json, from quantize.py run 20261125-234234_d-b678-r30-aug05-q8-int8 (exporter's
debug metadata stripped; 9 of 3,208 dev tokens tag differently from the float model at sensitivity 2.5). The
model before it, d-b67-r30-aug05 (quantize.py run 20261124-231957_d-b67-r30-aug05-q8-int8), is in git history
only (#297): to go back to it, run
`git show 73ff98cd:packages/agent/span_reader/tagger/model_q8.onnx > model_q8_d67.onnx` and set
SPAN_READER_MODEL to that file. Set SPAN_READER_MODEL to another
.onnx file from a quantize.py run, such as a run's float export (model_fp32.onnx), to use it instead;
config.json and tokenizer.json are read from the nearest folder above the file that holds them.
"""

import hashlib
import logging
import os
import re
import threading
from collections import OrderedDict
from functools import cache
from pathlib import Path
from typing import Any

log = logging.getLogger("span_reader")

MODEL_PATH = Path(os.environ.get("SPAN_READER_MODEL") or Path(__file__).resolve().parent / "tagger" / "model_q8.onnx")
#: CPU threads for one message (the eval's latency is measured on one).
THREADS = 1
#: Sensitivity: added to every token's "O" (not private) logit, so only surer tags survive. 2.5 was
#: chosen from a sweep of 0 to 3 on the dev sets only (held/dev_cases.jsonl and the dev chats in
#: chat_cases.jsonl: results tagger-b123-o*-dev and chat-tagger-b123-o*); the held-out test sets were
#: scored once, afterwards, at 2.5 (results heldout-tagger-*).
O_BIAS = 2.5
#: Tokens per window. A longer message is read in overlapping windows, so every token is tagged however
#: long the message is. The model takes up to 510, but it was fine-tuned on messages of at most 79
#: tokens and tags worse in long windows: on held-out messages joined 25 at a time (about 600 tokens),
#: 510-token windows fully hid 397 of 556 planted values, 96-token windows 463, and each message read
#: alone 478. 96 still reads every message of a trained length in one pass, as the evals did.
WINDOW = 96
#: Tokens two neighbouring windows share. Each shared token keeps the tags of the window that sees it
#: with more context, so a span cut by one window's edge is read whole by the other.
OVERLAP = 48
#: Longest message read (about 2,000 tokens). Longer text is refused, never read in part.
MAX_CHARS = 8000
#: Seconds read_spans waits for the model to finish loading.
LOAD_WAIT_S = 15
#: The span types read_spans returns: the ones the tagger was fine-tuned for. "financial" is a bank account or
#: card number (whole or its last digits) or a UPI ID; "address" is a house or street address, never a 0x one.
#: The base model's other labels (org, id_number, date_of_birth, secret) were not fine-tuned and are dropped.
SPAN_TYPES = ("person", "amount", "reason", "time", "email", "phone", "address", "financial", "url", "username")

# Decoding (decode below); training/span_tagger/tagger.py imports it, so evaluations decode as the reader does.
OUT_TYPE = {"PERSON": "person", "PERSON_L2": "person", "AMOUNT": "amount", "REASON": "reason", "TIME": "time"}
WORD_CHAR = re.compile(r"[\w'’@.\-/+]")
NUMBER_CHAR = re.compile(r"[\d.,]")
TIME_CHAR = re.compile(r"[\w'’:.]")  # "3:02pm", "9 a.m."


class SpanReaderUnavailable(Exception):
    """The model is not installed, failed to load, or is still loading."""


_model: Any = None
_tok: Any = None
_labels: list[str] = []
_load_error: str | None = None
_loaded = threading.Event()
_load_lock = threading.Lock()
_run_lock = threading.Lock()  # one message at a time: the model is not shared across threads

#: Readings already made, so a chat's earlier messages are not read again on every /chat request (the server labels
#: the whole chat each time, and each message after the first takes up to six readings: about 1.5 s per request for
#: a 30-message chat on a laptop CPU, PR #266 review). A reading depends only on (text, previous), so it is kept
#: under a SHA-256 digest of the two, as the spans' (start, end, type) only: nothing the user wrote is kept, and the
#: span texts are cut from the message again when it comes back. The newest CACHE_SIZE readings are kept.
CACHE_SIZE = 4096
_cache: OrderedDict[bytes, tuple[tuple[int, int, str], ...]] = OrderedDict()
_cache_lock = threading.Lock()


def decode(text: str, offsets: list[tuple[int, int]], pred: list[int], label_list: list[str]) -> list[dict]:
    """BIO tags -> [{"start", "end", "text", "type"}], each span widened to whole words (a word split
    across tokens can come back half-tagged)."""
    spans: list[list] = []
    for (a, b), p in zip(offsets, pred):
        if b <= a:
            continue
        lab = label_list[p]
        if lab == "O":
            continue
        kind = lab[2:]
        last = spans[-1] if spans else None
        joins = last and last[2] == kind and (lab.startswith("I-") or not text[last[1]:a].strip())
        if joins and (lab.startswith("I-") or a == last[1]):
            last[1] = b
        else:
            spans.append([a, b, kind])
    out = []
    for a, b, kind in spans:
        grows = NUMBER_CHAR if kind == "AMOUNT" else TIME_CHAR if kind == "TIME" else WORD_CHAR  # "0.001eth": the amount stops at the number
        while a > 0 and grows.match(text[a - 1]):
            a -= 1
        while b < len(text) and grows.match(text[b]) and (text[b] not in ".-/:" or kind == "TIME" and b + 1 < len(text)
                                                          and text[b + 1].isalnum()):
            b += 1
        if kind == "TIME" and re.search(r"[ap]\.m$", text[a:b], re.IGNORECASE) and text[b:b + 1] == ".":
            b += 1  # "9 a.m." keeps its last dot
        if kind == "AMOUNT":  # a token like "1eth" can carry the asset into the span itself
            m = re.match(r"(.*?\d[\d.,]*)\s*[A-Za-z]{2,}$", text[a:b])
            if m and not re.search(r"\d\s*[kK]$", text[a:b]):
                b = a + len(m.group(1))
        while a < b and text[a].isspace():
            a += 1
        out.append({"start": a, "end": b, "text": text[a:b], "type": OUT_TYPE.get(kind, kind.lower())})
    return out


def _spans(text: str) -> list[dict]:
    import numpy as np

    enc = _tok.encode(text)  # <s> tokens </s>
    bos, eos, ids = enc.ids[0], enc.ids[-1], enc.ids[1:-1]
    logits = np.empty((len(ids), len(_labels)), dtype=np.float32)
    start = 0
    while True:
        end = min(start + WINDOW, len(ids))
        x = np.array([[bos, *ids[start:end], eos]], dtype=np.int64)
        window = _model.run(["logits"], {"input_ids": x, "attention_mask": np.ones_like(x)})[0][0][1:-1]
        keep = 0 if start == 0 else OVERLAP // 2  # the first half of the overlap stays with the window before
        logits[start + keep:end] = window[keep:]
        if end == len(ids):
            break
        start = end - OVERLAP
    logits[:, _labels.index("O")] += O_BIAS
    return decode(text, [tuple(o) for o in enc.offsets[1:-1]], logits.argmax(-1).tolist(), _labels)


def _load() -> None:
    global _model, _tok, _labels, _load_error
    try:
        import json

        import onnxruntime as ort
        from tokenizers import Tokenizer

        run_dir = next(p for p in MODEL_PATH.parents if (p / "tokenizer.json").exists())
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = THREADS
        model = ort.InferenceSession(str(MODEL_PATH), opts, providers=["CPUExecutionProvider"])
        _tok = Tokenizer.from_file(str(run_dir / "tokenizer.json"))
        id2label = json.loads((run_dir / "config.json").read_text(encoding="utf-8"))["id2label"]
        _labels = [id2label[str(i)] for i in range(len(id2label))]
        _model = model
        _spans("warm up")
        log.info("span reader ready: %s/%s, o_bias %s", run_dir.name, MODEL_PATH.name, O_BIAS)
    except ImportError:
        _model, _load_error = None, "not_installed"
        log.warning("span reader: onnxruntime is not installed (uv sync in packages/agent)")
    except Exception as error:  # noqa: BLE001 - any load failure means "no reading", never a crash
        _model, _load_error = None, "load_failed"
        log.warning("span reader failed to load from %s: %s", MODEL_PATH, type(error).__name__)
    finally:
        _loaded.set()


def start_loading() -> None:
    """Loads the tagger in the background (once), so the first message does not wait for it."""
    with _load_lock:
        if not _loaded.is_set() and not any(t.name == "span-reader-load" for t in threading.enumerate()):
            threading.Thread(target=_load, name="span-reader-load", daemon=True).start()


def read_spans(text: str, previous: str | None = None) -> list[dict]:
    """The private spans in `text` (SPAN_TYPES: people, reasons, amounts, times, contact and bank details), as
    [{"start", "end", "text", "type"}]. `previous`: the user's message before this one in the chat, read as context
    only (nothing in it is returned). Raises SpanReaderUnavailable (never cached).

    The first reading is the tagger's own, unchanged. Further readings may only add what it did not cover, where the
    tagger is known to read poorly. They were ported from test/span-tagger-edge-cases and measured on the d-b678
    tagger with tests/agent/test_span_tagger_edge_cases.py. In the worst case a message is read six times: once as
    written, once for reasons, once after the previous message and up to PROBES (3) times for bare names.
    - a reason written without "for": in brackets ("(rent)"), as a hashtag ("#rent") or as a clause after the
      amount ("2 eth, he's in rehab"), read again with "for" in that place; only reasons found there are added.
    - a follow-up ("its for the pizza", "wait not Neha, Kabir"), read again after the previous message, which
      alone does not look like a payment; only people and reasons are added.
    - in a short follow-up, a capitalised word that does not start a sentence, read again with "send it to" before
      it; added if it then reads as a person.
    Zero-width characters are left out of every reading ("Ar\u200bjun" is read as "Arjun").
    A reading already made for the same (text, previous) is taken from the cache (_cache)."""
    key = hashlib.sha256(f"{len(previous or '')}:{previous or ''}\0{text}".encode("utf-8", "surrogatepass")).digest()
    with _cache_lock:
        found = _cache.get(key)
        if found is not None:
            _cache.move_to_end(key)
    if found is None:
        spans = _read_spans(text, previous)
        found = tuple((s["start"], s["end"], s["type"]) for s in spans)
        with _cache_lock:
            _cache[key] = found
            _cache.move_to_end(key)
            while len(_cache) > CACHE_SIZE:
                _cache.popitem(last=False)
    return _one_line(text, [{"start": a, "end": b, "text": text[a:b], "type": kind} for a, b, kind in found])


#: An amount as one line holds it: digits with an optional currency sign before or a unit after ("0.05 ETH").
_AMOUNT_PIECE = re.compile(r"[$€£¥₹]?\s*\d[\d,]*(?:\.\d+)?\s*[A-Za-z]{0,6}")


def _one_line(text: str, spans: list[dict]) -> list[dict]:
    """Spans that never run over a line break. The tagger can read across one: an invoice's "0.05 ETH" and the
    "Subtotal (50" on the next line as one amount, which hid the table's last row and its subtotal from the model.
    A span is cut at each line break. Any other kind keeps every line, so none of it is shown. An amount keeps only
    the lines that are an amount by themselves: the other lines of it ("Subtotal (50") are shown, on purpose, as
    they are no amount. A unit alone on its line ("ETH" under "0.05") is shown the same way; it says nothing private."""
    out = []
    for s in spans:
        if "\n" not in s["text"]:
            out.append(s)
            continue
        start = s["start"]
        for line in s["text"].split("\n"):
            core = line.strip()
            if core and (s["type"] != "amount" or _AMOUNT_PIECE.fullmatch(core)):
                a = start + line.index(core)
                out.append({"start": a, "end": a + len(core), "text": core, "type": s["type"]})
            start += len(line) + 1
    return out


def clear_cache() -> None:
    """Forgets every reading (tests; a different tagger)."""
    with _cache_lock:
        _cache.clear()


def _read_spans(text: str, previous: str | None) -> list[dict]:
    """read_spans without the cache."""
    start_loading()
    if not _loaded.wait(LOAD_WAIT_S):
        raise SpanReaderUnavailable("loading")
    if _model is None:
        raise SpanReaderUnavailable(_load_error or "load_failed")
    if len(text) > MAX_CHARS:
        raise SpanReaderUnavailable("too_long")
    invisible = [(m.start(), m.end(), "") for m in INVISIBLE.finditer(text)]
    hint_edits, hinted = reason_hints(text, invisible)

    def read(edits: list[tuple[int, int, str]]) -> list[dict]:
        shown, back = rewrite(text, sorted(edits))
        return back(_spans(shown))

    def added(edits: list[tuple[int, int, str]]) -> list[dict]:
        """A further reading's spans without the brackets, "#" and public words at their edges ("on base")."""
        return [s for s in (strip_public(text, trim(text, s)) for s in read(edits)) if s["end"] > s["start"]]

    def new(s: dict, spans: list[dict]) -> bool:
        return s["end"] > s["start"] and not any(s["start"] < o["end"] and o["start"] < s["end"] for o in spans)

    with _run_lock:
        spans = read(invisible)
        if hint_edits:
            for s in added(invisible + hint_edits):
                if s["type"] == "reason" and any(a <= s["start"] and s["end"] <= b for a, b in hinted) and new(s, spans):
                    spans.append(s)
        context = INVISIBLE.sub("", previous or "").strip()[-CONTEXT_CHARS:]
        if context and len(context) + len(text) <= MAX_CHARS:
            for s in added([(0, 0, context + "\n"), *invisible]):
                if s["type"] in ("person", "reason") and new(s, spans):
                    spans.append(s)
        if context and len(WORD.findall(text)) <= PROBE_WORDS:
            reasons = [s for s in spans if s["type"] == "reason"]
            probes = [m for m in PROBE_NAME.finditer(text) if not is_public_word(m.group())][:PROBES]
            for m in probes:
                found = {"start": m.start(), "end": m.end(), "text": m.group(), "type": "person"}
                inside_reason = any(r["start"] <= m.start() and m.end() <= r["end"] for r in reasons)
                if not new(found, spans) or inside_reason or SENTENCE_END.search(text[: m.start()]):
                    continue
                if any(s["type"] == "person" and s["start"] <= m.start() and m.end() <= s["end"]
                       for s in read([(m.start(), m.start(), "send it to "), *invisible])):
                    spans.append(found)
    return sorted((s for s in spans if s["type"] in SPAN_TYPES), key=lambda s: s["start"])


#: Zero-width characters, which split a word for the tokenizer ("Ar\u200bjun" was read as no name at all).
INVISIBLE = re.compile("[\u200b-\u200d\u2060\ufeff\u00ad]")
#: The end of the previous message read as context (characters; about two reading windows at most).
CONTEXT_CHARS = 300
#: Messages of at most this many words are probed for bare names, at most PROBES of them.
PROBE_WORDS = 12
PROBES = 3
WORD = re.compile(r"[^\W\d_][\w'’]*")
#: A capitalised word ("Kabir"); one that starts the message or a sentence is not probed ("Mark all as read").
PROBE_NAME = re.compile(r"\b[A-Z][a-z]+\b")
SENTENCE_END = re.compile(r"(?:^|[.!?\n])\s*$")
#: Where a reason is written without "for", which the tagger reads poorly (it learned "for X" reasons well):
#: in brackets ("(rent)", "[rent]"), as a hashtag ("#rent"), or as a clause after a comma or dash following a
#: number ("2 eth, he's in rehab"). Each group 1 is the text a reason may be.
REASON_BRACKETS = re.compile(r"[(\[]\s*([^()\[\]\n]*?[^\W\d_][^()\[\]\n]*?)\s*[)\]]")
REASON_HASHTAG = re.compile(r"(?<![\w#])#([^\W\d_][\w-]*)")
REASON_CLAUSE = re.compile(r"\d[^,\n]*?(?:,(?!\d)|\s[-–—])\s*([^,.;:!?()\[\]\n]*[^\W\d_][^,.;:!?()\[\]\n]*)")
#: A clause or bracket that already says how it relates needs no "for" ("(for rent)", ", because he's sick").
FOR_WORD = re.compile(r"(?i)\bfor\b")
HAS_INTRODUCER = re.compile(r"(?i)^(?:for|because|since|as|towards?|re|regarding|covering)\b")


def reason_hints(text: str, taken: list[tuple[int, int, str]]) -> tuple[list[tuple[int, int, str]], list[tuple[int, int]]]:
    """Edits that put "for" before each place a reason may stand without one, and those places in `text`.
    Places that overlap another edit (`taken`) are left alone."""
    edits: list[tuple[int, int, str]] = []
    places: list[tuple[int, int]] = []

    def free(a: int, b: int) -> bool:
        return not any(a < e and s < b for s, e, w in taken + edits if w) and not any(a < e and s < b for s, e in places)

    for m in REASON_BRACKETS.finditer(text):
        # Brackets holding a number are settings or details ("(max slippage 1%)"), not a reason.
        if free(m.start(), m.end()) and not any(c.isdigit() for c in m.group(1)):
            word = "" if HAS_INTRODUCER.match(m.group(1)) else "for "
            edits += [(m.start(), m.start(1), word), (m.end(1), m.end(), "")]
            places.append((m.start(1), m.end(1)))
    for m in REASON_HASHTAG.finditer(text):
        if free(m.start(), m.end()) and not is_public_word(m.group(1)):
            edits.append((m.start(), m.start(1), "for "))
            places.append((m.start(1), m.end(1)))
    for m in REASON_CLAUSE.finditer(text):
        clause = m.group(1).rstrip()
        sep = m.start(1) - 1
        while sep > 0 and text[sep].isspace():
            sep -= 1  # back to the comma or dash
        while sep > 0 and text[sep] != "," and text[sep - 1].isspace():
            sep -= 1  # and the space before a dash
        # A clause that holds "for" anywhere is read well as written ("it was meant for Pradeep").
        if clause and not HAS_INTRODUCER.match(clause) and not FOR_WORD.search(clause) and free(sep, m.start(1) + len(clause)):
            edits.append((sep, m.start(1), " for "))
            places.append((m.start(1), m.start(1) + len(clause)))
    # Edits at one place keep the order they were made in: an insert at a bracket's start stays before its removal.
    return sorted(edits, key=lambda e: (e[0], e[1])), places


def trim(text: str, span: dict) -> dict:
    """A span without the brackets, "#" or spaces a rewrite may have left at its edges."""
    a, b = span["start"], span["end"]
    while a < b and (text[a].isspace() or text[a] in "([#,-–—"):
        a += 1
    while b > a and (text[b - 1].isspace() or text[b - 1] in ")],"):
        b -= 1
    return {**span, "start": a, "end": b, "text": text[a:b]}


def rewrite(text: str, edits: list[tuple[int, int, str]]) -> tuple[str, Any]:
    """`text` with each (start, end) replaced by its new text (sorted, not overlapping), and a function that maps
    spans read on the new text back onto `text`. A span inside new text is dropped (an added "for"); one that only
    touches new text keeps the whole original piece it touches."""
    pieces: list[tuple[int, int, int, int]] = []  # (start, end) in the shown text, (start, end) in `text`
    out, at = [], 0
    for start, end, new in edits:
        out.append(text[at:start])
        shown_at = sum(map(len, out))
        out.append(new)
        pieces.append((shown_at, shown_at + len(new), start, end))
        at = end
    out.append(text[at:])
    shown = "".join(out)

    def where(i: int, is_end: bool) -> int:
        """Position `i` of the shown text in `text`; inside a placeholder, the edge of the value it stands for."""
        shift = 0
        for s, e, orig_s, orig_e in pieces:
            if i <= s:
                break
            if i < e:
                return orig_e if is_end else orig_s
            shift = orig_e - e
        return i + shift

    def back(spans: list[dict]) -> list[dict]:
        if not pieces:
            return spans
        out_spans = []
        for sp in spans:
            if any(s <= sp["start"] and sp["end"] <= e for s, e, _, _ in pieces):
                continue  # inside a placeholder ("1" of "<ADDR_1>")
            a, b = where(sp["start"], False), where(sp["end"], True)
            out_spans.append({**sp, "start": a, "end": b, "text": text[a:b]})
        return out_spans

    return shown, back


# Words the extra readings never take as a name or a reason on their own (the first reading is never filtered).
#: Networks in networks.json and well-known ones; names that are everyday words ("scroll", "blast") left out.
NETWORK_WORDS = {
    "ethereum", "mainnet", "base", "arbitrum", "optimism", "polygon", "zksync", "linea", "bsc", "bnb", "avalanche",
    "avax", "gnosis", "solana", "tron", "holesky", "sepolia", "anvil", "l2",
}  # fmt: skip
#: Wallet apps and services, named in chats but never private ("phantom says tx failed").
APP_WORDS = {
    "metamask", "phantom", "rainbow", "coinbase", "trezor", "opensea", "binance", "uniswap", "aave", "zerion",
    "rabby", "etherscan", "ethps", "walletconnect", "cow",
}  # fmt: skip
#: Brands that are everyday words in lower case: public only when capitalised ("my Ledger", "a Safe multisig").
CAPITALISED_BRANDS = {"Safe", "Trust", "Ledger", "Rainbow", "Argent", "Frame", "Zengo"}
#: Function words, pronouns and chat filler in English and Hinglish: a span made only of these names no one and
#: gives no reason (with the previous message as context the tagger sometimes marks a whole clause).
FUNCTION_WORDS = {
    "the", "a", "an", "my", "your", "his", "her", "their", "our", "me", "i", "you", "it", "its", "of", "for", "to",
    "on", "in", "this", "that", "last", "all", "any", "some", "how", "do", "does", "is", "are", "was", "were", "what",
    "hey", "hi", "hello", "please", "pls", "plz", "thanks", "thank", "ok", "okay", "lol", "btw", "sec", "actually",
    "just", "now", "right", "yeah", "yes", "no", "not", "sure", "urgent", "urgently", "wait", "also", "too", "and",
    "or", "but", "so", "then", "if", "when", "which", "who", "where", "why", "there", "here", "same", "other",
    "another", "first", "next", "say", "says", "said", "get", "got", "didn't", "didnt", "doesn't", "isn't", "wasn't",
    "did", "done", "has", "have", "had", "be", "been", "let", "lets", "let's", "go", "went", "from", "with", "about", "at", "by", "up", "out", "can", "could", "will", "would", "should", "need", "want",
    "add", "note", "send", "pay", "sent", "paid", "make", "set", "check", "think", "know", "see", "again", "instead",
    "he", "she", "they", "him", "them", "we", "us", "he's", "she's", "it's", "they're",
    "ke", "ka", "ki", "ko", "liye", "bhi", "hai", "hain", "tha", "thi", "de", "se", "pe", "par", "mein", "aur",
    "ye", "yeh", "wo", "woh", "mujhe", "mera", "meri", "kar", "karo", "na", "nahi", "mat",
}  # fmt: skip


@cache
def _tokens() -> frozenset[str]:
    from agent_core.networks import token_words

    return frozenset(token_words())


def is_public_word(word: str) -> bool:
    """A network, wallet app, token symbol or function word: never a name or a reason by itself."""
    w = word.lower().replace("’", "'")
    bare = w.removesuffix("'s")
    return (word in CAPITALISED_BRANDS
            or any(x in NETWORK_WORDS or x in APP_WORDS or x in FUNCTION_WORDS or x in _tokens() for x in (w, bare)))


def strip_public(text: str, span: dict) -> dict:
    """A span without the public words (is_public_word) and punctuation at its edges; empty when all are public."""
    words = [m for m in WORD.finditer(text, span["start"], span["end"]) if not is_public_word(m.group())]
    if not words:
        return {**span, "end": span["start"], "text": ""}
    a, b = words[0].start(), words[-1].end()
    return {**span, "start": a, "end": b, "text": text[a:b]}
