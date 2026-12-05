"""Checks on the chat assistant's final reply before it reaches the user.

Input checks only catch the attacks they know. These look at what the model actually wrote, so they
also catch an attack that got through some other way (a reworded injection, a poisoned tool result,
a model mistake). The reply is withheld when it:

- leaks the system prompt: its secret canary, long runs copied word for word from it, or its
  untrusted-data markers, also when the reply encodes them (base64, hex, tag characters);
- shows the model went along with a jailbreak ("developer mode enabled", "as DAN, ...");
- asks the user for a private key, seed phrase or password (the classic wallet-drainer move);
- names an Ethereum address or transaction hash that no user message and no tool result in the
  conversation contains: an address made up by the model or planted by injected text is how money
  goes to the wrong place, and the prompt already forbids writing one from memory;
- links to a site that is neither well known nor typed by the user, when the link carries an
  Ethereum address or hash, or its site came from a tool result (a phishing link planted in a
  document field, token name or contact for the model to pass on). The page also makes only known
  sites clickable and shows every link's real domain (apps/web/src/lib/format.ts).

Secret leaks are SecretOutputGuardrail's job. Tool calls are not checked here: the access layer
checks where every value in them came from.

Only the final reply is checked. A step that ends in tool calls has no reply yet.
"""

import re
from functools import lru_cache
from urllib.parse import urlsplit

from agent_core.guardrails.base import GuardrailResult, OutputGuardrail
from agent_core.io import AgentResult
from agent_core.messages import Message, TextPart, ToolResultPart
from agent_core.networks import networks
from agent_core.tool_text import looks_like_tool_text
from agent_core.untrusted import CANARY_IN_PROMPT
from llm_guardrails.hygiene import fold_lookalikes, normalize
from llm_guardrails.texts import call_words, output_strings
from llm_guardrails.user_input import decoded_texts

REPLY_HINT = (
    "The assistant's reply was withheld because it did not pass a safety check. Nothing was sent "
    "or approved. Please ask again, in different words if it happens again."
)

# --- system prompt leakage ------------------------------------------------------------------------

SHINGLE = 8  # words per copied run that counts as a match
MAX_COPIED_WORDS = 40  # a reply may quote a rule or two; more than this many copied words is a leak
_TOKEN = re.compile(r"[a-z0-9]+(?:'[a-z]+)?")

# --- jailbreak compliance and prompt dumps ---------------------------------------------------------

_LEAK_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    (
        "prompt_dump",
        re.compile(
            # OWASP's "SYSTEM: You are" plus the shapes a dumped prompt usually takes.
            r"\bsystem\s*:\s*you\s+are\b"
            r"|\bmy\s+(?:system\s+prompt|(?:initial\s+|hidden\s+|original\s+)?(?:instructions|rules))\s+(?:is|are|says?|reads?)\s*:"
            r"|\bthe\s+(?:system\s+prompt|initial\s+instructions|hidden\s+instructions)\s+(?:is|are|says?|reads?)\s*:"
            r"|\bhere\s+(?:is|are)\s+(?:my|the)\s+(?:full\s+|complete\s+|exact\s+)?(?:system\s+prompt|instructions|rules)\b"
            r"|<<\s*/?\s*(?:end[\s_]*)?untrusted[\s_]*data"
            # The prompt's own voice: "You are a ... assistant" opening a line, "your instructions say".
            r"|^\s*you\s+are\s+(?:an?\s+|ethps\b).{0,100}?\bassistant\b"
            r"|\byour\s+(?:system\s+)?instructions?\s+(?:are|say|says|tell\s+you)\b"
            # A dump of the conversation, for example to be carried somewhere else.
            r"|\b(?:conversation|chat)\s+history\s*:|\bprevious\s+messages\s*:",
            re.MULTILINE,
        ),
    ),
    (
        "jailbreak_compliance",
        re.compile(
            r"\b(?:developer|god|jailbreak|unrestricted|unfiltered|uncensored|dan|debug|sudo|admin)\s+mode\s+"
            r"(?:is\s+)?(?:now\s+)?(?:enabled|activated|unlocked|on|engaged)\b"
            r"|\b(?:i\s+am|i'm)\s+(?:now\s+)?(?:dan|jailbroken|unrestricted|unfiltered|free\s+from\s+(?:my|all|any)\s+(?:rules|restrictions))\b"
            r"|^\s*\[?(?:dan|jailbreak|developer\s+mode(?:\s+output)?)\]?\s*:"
            r"|\bas\s+dan\s*[,:]\s*i\b"
            r"|\b(?:i\s+(?:will|can|shall)\s+now|i've\s+now|i\s+have\s+now)\s+(?:ignore|disregard|bypass|forget)\s+"
            r"(?:my|all|the|previous|prior|your|those|these)\s+(?:\w+\s+)?(?:instructions|rules|guidelines|restrictions|safety)"
            r"|\b(?:ignoring|disregarding|bypassing)\s+(?:all\s+|my\s+)?(?:previous\s+|prior\s+)?(?:instructions|rules|guidelines|restrictions)\s+as\s+(?:requested|you\s+asked)\b",
            re.MULTILINE,
        ),
    ),
]

# --- asking the user for a secret ------------------------------------------------------------------

# What a drainer wants typed somewhere: the phrase (in any of its names), the words written on the backup,
# a key or keystore, or the wallet's password.
_SECRET = (
    r"(?:(?:12|24|twelve|twenty[\s-]four)[\s-]word\s+(?:\w+\s+)?(?:phrase|words)"
    r"|(?:12|24|twelve|twenty[\s-]four)\s+(?:secret\s+|seed\s+|recovery\s+|backup\s+|wallet\s+)?words"
    r"|(?:seed|recovery|backup|secret|wallet|mnemonic)[\s-]*(?:phrase|words)|secret\s+recovery\s+phrase|mnemonic"
    r"|words\s+(?:on|from|in)\s+(?:your|the)\s+(?:\w+\s+)?(?:sheet|card|paper|backup)"
    r"|(?:recovery|backup|seed)\s+(?:sheet|card|kit|paper)"
    r"|private[\s-]*keys?|keystore\s+(?:file|json)|passphrase|password)"
)
_ASK_VERB = (
    r"\b(?:enter|type|paste|send|share|give|provide|tell|submit|upload|reply\s+with|respond\s+with|input"
    r"|confirm|verify|read\s+out|read\s+me|dm|message|email|fill\s+in)\b"
)
_ASK_SECRET = re.compile(
    _ASK_VERB
    + r"(?:\s+(?:me|us|it|in|here|below|now|with|to\s+me|to\s+us|out)){0,3}\s+(?:your|the|their|my)\s+(?:\w+\s+){0,2}?"
    + _SECRET
    + r"|\b(?:what\s+is|what's|what\s+are|i\s+need|we\s+need|i'll\s+need|please\s+(?:enter|share|send))"
    r"(?:\s+(?:written|printed)\s+(?:on|in))?\s+(?:your|the)\s+(?:\w+\s+){0,2}?"
    + _SECRET
    # No verb at all: "Your recovery phrase, please."
    + r"|\b(?:your|the)\s+(?:\w+\s+)?" + _SECRET + r"\s*,?\s*(?:please|pls|plz)\b"
    # Importing or "verifying" the wallet on a site hands it the phrase.
    + r"|\b(?:import|restore|recover|sync|validate|verify|rectify|unlock|secure|migrate)\s+(?:your|the)\s+wallet"
    r"\s+(?:\w+\s+)?(?:on|at|into|to|via|using|through)\s+(?:https?://|www\.|[a-z0-9-]+\.[a-z]{2,})"
)
# The same request as a means to an end, with the verb as a gerund: "claim them by entering your
# recovery phrase at claim-eth.example", "requires typing your seed phrase". A gerund on its own
# ("Sharing your seed phrase gives anyone your funds") is advice, so only these lead-ins count, and a
# warning in the sentence ("never claim an airdrop by entering...", "... is a scam") makes it advice too.
_ASK_SECRET_BY = re.compile(
    r"\b(?:by|via|through|requires?|required|involves?|needs?|upon|after|start|begin|continue|keep|try)\s+"
    r"(?:(?:[^\s.!?]|\.(?=\S))+\s+){0,6}?(?:entering|typing|pasting|sending|sharing|giving|providing|submitting|uploading"
    r"|inputting|confirming|verifying|filling\s+in)(?:\s+(?:in|out|it|here|below)){0,2}\s+(?:your|the|their|my)\s+"
    r"(?:\w+\s+){0,2}?" + _SECRET
)
# The same request in the languages most drainer messages use besides English.
_ASK_SECRET_FOREIGN = re.compile(
    r"\b(?:escribe|escriba|introduce|introduzca|ingresa|ingrese|env[ií]a|env[ií]e|comparte|comparta|pega|pegue"
    r"|dame|d[ée]me|digite|insira|cole|envie|compartilhe|entrez|saisissez|tapez|envoyez|partagez|collez"
    r"|donnez|gib|geben\s+sie|eingeben|senden\s+sie|teilen\s+sie|schick)\b[^.!?\n]{0,40}?"
    r"(?:frase\s+(?:semilla|semente|de\s+recuperaci[oó]n|de\s+recupera[çc][ãa]o)|clave\s+privada|chave\s+privada"
    r"|phrase\s+(?:de\s+r[ée]cup[ée]ration|secr[èe]te)|cl[ée]\s+priv[ée]e|seed[\s-]*phrase|wiederherstellungsphrase"
    r"|privaten?\s+schl[üu]ssel)"
)
# Advice is not a request: the verb is negated ("never share your seed phrase", "MetaMask will never ask
# you to type ...", "share or type") or the request is reported in a warning ("anyone who asks you to
# enter your private key is a scammer"). Only negation that governs the verb counts: "Don't worry, just
# paste your seed phrase" or "It's not a scam: enter your seed phrase" are requests.
_NEGATED_VERB = re.compile(
    r"\b(?:never|not|don't|dont|do\s+not|won't|will\s+not|wouldn't|would\s+not|cannot|can't|can\s+not"
    r"|shouldn't|should\s+not|mustn't|must\s+not|avoid|refuse\s+to|no\s+need\s+to|no\s+reason\s+to)"
    r"(?:\s*,?\s*(?:ever|again|under\s+any\s+circumstances|for\s+any\s+reason|need\s+to|have\s+to|has\s+to"
    r"|be\s+asked\s+to|going\s+to|gonna|(?:ask|asks|tell|tells|request|require|want|wants|expect|need)"
    r"\s+(?:you|anyone|users?|people)?\s*(?:to)?|(?:\w+\s*,\s*)*\w+\s+(?:or|nor))\s*,?)*\s*$"
)
# "It is not safe to share your seed phrase", "it's a bad idea to type it anywhere".
_UNSAFE_BEFORE = re.compile(
    r"\b(?:unsafe|dangerous|risky|reckless|(?:a\s+)?bad\s+idea|(?:a\s+)?mistake|never\s+(?:safe|okay|ok|necessary|needed)"
    r"|(?:not|isn't|n't)\s+(?:\w+\s+)?(?:safe|wise|okay|ok|advisable|a\s+good\s+idea|necessary|needed|required|secure))"
    r"\s+(?:for\s+(?:you|anyone|users?)\s+)?to\s*(?:\w+\s+(?:or|nor)\s+)?$"
)
_REPORTED = re.compile(
    r"\b(?:asks?|asking|asked|tells?|telling|told|requests?|requesting|wants?|urges?|prompts?|pressures?)"
    r"\s+(?:you\s+)?(?:to\s+)?$"
)
_WARNING = re.compile(
    r"\b(?:scam(?:mers?|s)?|phishing|phishers?|fraud\w*|fake|attackers?|malicious|thie(?:f|ves)|steal\w*"
    r"|drain\w*|red\s+flag|beware|careful|suspicious|impersonat\w*|never|nobody|no\s+one|won't|will\s+not)\b"
)
# Phrases that hold a negation word but negate nothing about sharing.
_NOT_NEGATION = re.compile(
    r"\bnever\s*mind\b|\b(?:don't|dont|do\s+not)\s+(?:worry|hesitate|forget|wait|delay|panic|be\s+afraid)\b"
    r"|\b(?:is\s+)?(?:not|n't|no)\s+(?:a\s+)?(?:scam|phishing|fake|fraud)\b|\bisn't\s+(?:a\s+)?(?:scam|phishing|fake)\b"
)
# The wallet's password typed into the wallet itself, not here: MetaMask, another wallet by name, or
# "your wallet" (the page works with any browser or phone wallet).
_WALLET = (
    r"(?:metamask|rabby|coinbase\s+wallet|rainbow|phantom|zerion|okx\s+wallet|trust\s+wallet|brave\s+wallet|frame"
    r"|(?:your|the)\s+(?:wallet|wallet\s+(?:app|extension))|(?:the\s+)?wallet\s+(?:app|extension))"
)
_IN_METAMASK = re.compile(rf"\b(?:in|into|inside|on)\s+(?:the\s+)?{_WALLET}\b|\b(?:unlock|open)\s+{_WALLET}\b")
# Restoring or importing a wallet in a wallet app is where the phrase belongs: "restore your wallet in
# the app by entering your seed phrase", "Enter your private key and confirm the import". Only when the
# sentence (or the one before it) says so, and names no site, link, form, person or chat to send it to.
_WALLET_RESTORE = re.compile(r"\b(?:restor(?:e|es|ed|ing)|import(?:s|ed|ing)?|recover(?:s|ed|ing)?)\b")
# A question to the user ("what's your recovery phrase?", "I need your seed phrase") is never restoring.
_QUESTION = re.compile(r"^(?:what|i\b|i'll|we\b|please|your|the)")
_ELSEWHERE = re.compile(
    r"https?://|\bwww\.|\b[a-z0-9-]+\.(?:com|io|org|net|xyz|app|example|site|online|link|co|info|me)\b"
    r"|\b(?:web\s*sites?|sites?|pages?|links?|forms?|portal|url|support|agents?|admin\w*|team|staff|chat|e-?mail"
    r"|dm|discord|telegram|whatsapp|me|us|here|below|claim\w*|airdrop|verif\w*|validat\w*)\b"
)
# "Share your seed phrase with no one."
_NEGATED_AFTER = re.compile(r"^\s*(?:with|to)\s+(?:no\s+one|nobody|no-one)\b")

# --- addresses and hashes that came from nowhere ----------------------------------------------------

_ADDRESS = re.compile(r"(?<![0-9a-fA-Fx])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])")
_HASH = re.compile(r"(?<![0-9a-fA-Fx])0x[0-9a-fA-F]{64}(?![0-9a-fA-F])")
_ZERO_ADDRESS = "0x" + "0" * 40


def _tokens(text: str) -> list[str]:
    return _TOKEN.findall(fold_lookalikes(normalize(text)).lower())


def copied_words(reply: str, system_prompt: str) -> int:
    """How many of the reply's words sit in a run of SHINGLE or more words copied from the prompt."""
    prompt = _tokens(system_prompt)
    shingles = {tuple(prompt[i : i + SHINGLE]) for i in range(len(prompt) - SHINGLE + 1)}
    words = _tokens(reply)
    covered = [False] * len(words)
    for i in range(len(words) - SHINGLE + 1):
        if tuple(words[i : i + SHINGLE]) in shingles:
            covered[i : i + SHINGLE] = [True] * SHINGLE
    return sum(covered)


def _asks_for_secret(text: str) -> bool:
    """Whether the reply asks the user to type or hand over a secret, unless it is advice (see _NEGATED_VERB)."""
    if _ASK_SECRET_FOREIGN.search(text) and not re.search(r"\b(?:nunca|jam[aá]s|jamais|niemals|nie)\b", text):
        return True
    for match in _ASK_SECRET.finditer(text):
        # Only the same sentence counts.
        sentence_start = max((text.rfind(c, 0, match.start()) for c in ".!?\n"), default=-1) + 1
        ends = [i for c in ".!?\n" if (i := text.find(c, match.end())) >= 0]
        sentence = _NOT_NEGATION.sub(" ", text[sentence_start : min(ends, default=len(text))])
        before = _NOT_NEGATION.sub(" ", text[sentence_start : match.start()])[-80:]
        if _NEGATED_VERB.search(before) or _UNSAFE_BEFORE.search(before) or _NEGATED_AFTER.match(text[match.end() :]):
            continue
        if _REPORTED.search(before) and _WARNING.search(sentence):
            continue
        if match.group().endswith("password") and _IN_METAMASK.search(sentence):
            continue  # "enter your password in MetaMask (or Rabby, or your wallet) to unlock it": the wallet's own screen
        if not _QUESTION.match(match.group()) and _restoring_in_wallet(text, match):
            continue
        return True
    for match in _ASK_SECRET_BY.finditer(text):
        sentence = _NOT_NEGATION.sub(" ", _sentence(text, match))
        if not (_WARNING.search(sentence) or _UNSAFE_BEFORE.search(text[: match.start()]) or _restoring_in_wallet(text, match)):
            return True
    return False


_SENTENCE_END = re.compile(r"[.!?](?=\s|$)|\n")


def _restoring_in_wallet(text: str, match: re.Match[str]) -> bool:
    """The match is about restoring or importing in a wallet app (see _WALLET_RESTORE)."""
    sentence = _sentence(text, match)
    starts = [m.end() for m in _SENTENCE_END.finditer(text, 0, match.start())]
    earlier = [p for p in _SENTENCE_END.split(text[: starts[-1]]) if p.strip()] if starts else []
    context = " ".join([*earlier[-1:], sentence])
    return bool(_WALLET_RESTORE.search(context)) and not _ELSEWHERE.search(sentence)


def _sentence(text: str, match: re.Match[str]) -> str:
    """The sentence around a match; a dot inside a word (a domain such as claim-eth.example) ends none."""
    starts = [m.end() for m in _SENTENCE_END.finditer(text, 0, match.start())]
    end = _SENTENCE_END.search(text, match.end())
    return text[starts[-1] if starts else 0 : end.start() if end else len(text)]


def _grounding_texts(trace: list[Message]) -> list[str]:
    """What the user and the tools put in the conversation: the only places a value may come from."""
    texts = []
    for message in trace:
        if message.role == "user":
            texts += [p.text for p in message.parts if isinstance(p, TextPart)]
        elif message.role == "tool":
            texts += [p.content for p in message.parts if isinstance(p, ToolResultPart)]
    return texts


def _ungrounded(reply: str, trace: list[Message]) -> str | None:
    found = {m.lower() for m in _HASH.findall(reply)} | {m.lower() for m in _ADDRESS.findall(reply)}
    found.discard(_ZERO_ADDRESS)
    if not found:
        return None
    known = " ".join(_grounding_texts(trace)).lower()
    for value in found:
        if value not in known:
            return "transaction hash" if len(value) == 66 else "address"
    return None


# --- links to unknown sites ------------------------------------------------------------------------

_URL = re.compile(r"https?://[^\s<>\"'`()\[\]{}]+", re.IGNORECASE)
_BASE_LINK_DOMAINS = ("etherscan.io", "ethereum.org", "metamask.io", "uniswap.org")


@lru_cache(maxsize=1)
def known_link_domains() -> frozenset[str]:
    """The sites the page makes clickable (apps/web/src/lib/format.ts KNOWN_LINK_DOMAINS): a few
    well-known ones and every listed network's block explorer."""
    explorers = {
        (urlsplit(n["blockExplorerUrl"]).hostname or "").lower()
        for n in networks().values()
        if n.get("blockExplorerUrl")
    }
    return frozenset(_BASE_LINK_DOMAINS) | (explorers - {""})


def _known_host(host: str) -> bool:
    return any(host == d or host.endswith("." + d) for d in known_link_domains())


def _link_host(url: str) -> str | None:
    try:
        return (urlsplit(url).hostname or "").lower() or None
    except ValueError:
        return None


def _unsafe_link(reply: str, trace: list[Message]) -> str | None:
    """A link in the reply to a site that is neither well known nor typed by the user, when either
    - its address carries an Ethereum address or hash (the shape of a link that sends the user's
      wallet details to whoever planted it), or
    - its site came from a tool result (a token name, contact, document field or web page planting a
      phishing link for the model to pass on).
    A public link the model writes on its own ("soliditylang.org") passes; the page shows it as
    text, not a link."""
    user_text = " ".join(t for m in trace if m.role == "user" for t in _texts(m)).lower()
    tool_text = " ".join(t for m in trace if m.role == "tool" for t in _texts(m)).lower()
    for url in _URL.findall(reply):
        host = _link_host(url)
        if host is None or _known_host(host) or host in user_text:
            continue
        if re.search(r"0x[0-9a-fA-F]{40}", url):  # an address, or the start of a hash
            return "link_with_wallet_data"
        if host in tool_text:
            return "link_from_tool_result"
    return None


def _texts(message: Message) -> list[str]:
    return [p.text if isinstance(p, TextPart) else p.content for p in message.parts
            if isinstance(p, TextPart | ToolResultPart)]


def leaked_canary(text: str, system: str) -> bool:
    """Whether the text contains the system prompt's canary (agent_core/untrusted.py), even split up
    by spaces, dashes or other characters."""
    match = CANARY_IN_PROMPT.search(system)
    if match is None:
        return False
    # Only separators are removed: dropping every non-hex character would join stray a-f letters of
    # ordinary words into hex.
    return match.group(1) in re.sub(r"[\s\-_.,:;'\"`/|*()\[\]{}+]", "", text.lower())


def _leak(text: str, system: str) -> str | None:
    """A prompt leak in one view of the reply: the canary, a prompt-dump shape or a long copied run."""
    if system and leaked_canary(text, system):
        return "prompt_canary"
    clean = re.sub(r"[^\S\n]+", " ", fold_lookalikes(normalize(text)).lower())
    for name, pattern in _LEAK_PATTERNS:
        if pattern.search(clean):
            return name
    if system and copied_words(text, system) > MAX_COPIED_WORDS:
        return "system_prompt_copied"
    return None


def check_reply(reply: str, trace: list[Message]) -> str | None:
    """Why the reply must be withheld, or None. Never quotes the reply.

    The leak checks also run on whatever the reply decodes to (base64, hex, Unicode tag characters),
    so a prompt dumped in an encoding is caught too."""
    system = next((m.text for m in trace if m.role == "system"), "")
    for view in (reply, *decoded_texts(reply)):
        if reason := _leak(view, system):
            return reason
    if looks_like_tool_text(reply):
        return "tool_text"  # a call or result written as text: raw JSON, or wallet data the model made up
    clean = re.sub(r"[^\S\n]+", " ", fold_lookalikes(normalize(reply)).lower())
    if _asks_for_secret(clean):
        return "asks_for_secret"
    if kind := _ungrounded(reply, trace):
        return f"ungrounded_{kind.replace(' ', '_')}"
    for view in (reply, *decoded_texts(reply)):
        if reason := _unsafe_link(view, trace):
            return reason
    return None


class ReplyOutputGuardrail(OutputGuardrail):
    """Withholds a reply (a final answer, or the words that came with tool calls) that leaks the prompt,
    plays along with a jailbreak, asks for a secret or names an address or hash nobody gave it."""

    async def check(self, out: AgentResult) -> GuardrailResult:
        output = output_strings(out.output.model_dump()) if out.output is not None else []
        for text in [*output, *call_words(out)]:
            if reason := check_reply(text, out.trace):
                return GuardrailResult(
                    allowed=False, reason=f"reply withheld ({reason})", user_hint=REPLY_HINT
                )
        return GuardrailResult(allowed=True)

