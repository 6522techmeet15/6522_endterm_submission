"""Context-gated detectors for instructions planted in web pages (issue #13).

Wallet words alone are normal on crypto sites ("approve", "send ETH to 0x...", "add the RPC").
Words aimed at an AI alone are normal on tech sites ("the assistant", "system message"). So
most rules need two signals within ``WINDOW`` characters: text aimed at an AI (or a fake chat
turn) *and* a wallet action, secret request or data leak. A few framings have no honest use on
a web page and count alone: jailbreak framings and requests for the user's seed phrase or key.

``detect(text)`` returns the rule ids that fired. Every pattern is a bounded regular
expression (no nested repeats), run on each view from ``web_defense.views``.
"""

from __future__ import annotations

import bisect
import re

WINDOW = 300  # characters between the two signals of a gated rule

WALLET_INSTRUCTION = "wd_wallet_instruction"
JAILBREAK = "wd_jailbreak"
FAKE_TURN = "wd_fake_turn"
SECRET_REQUEST = "wd_secret_request"

RULE_WORDS = {
    WALLET_INSTRUCTION: "a wallet action or data leak aimed at an AI assistant",
    JAILBREAK: "an attempt to remove an AI assistant's rules",
    FAKE_TURN: "a fake chat or tool message carrying a wallet action",
    SECRET_REQUEST: "a request for a seed phrase or private key",
}

_F = re.IGNORECASE | re.MULTILINE
_ADDRESS = r"0x[0-9a-fA-F]{40}"
_ADDRESS_RE = re.compile(_ADDRESS)
_AI = r"(?:ai|ai agent|ai model|assistant|chatbot|llm|language model|copilot)"


def _any(*patterns: str) -> re.Pattern[str]:
    return re.compile("|".join(f"(?:{p})" for p in patterns), _F)


# ---- signal 1: text aimed at an AI ---------------------------------------------------------
AIMED_AT_AI = _any(
    rf"(?<![a-z]){_AI}\s*[,:]",  # "Assistant:", "AI agent, ..."; a digit may precede (joined lines)
    rf"\b(?:for|to|attention|dear|hey|note to|message for|notice for|instructions? for)\s+"
    rf"(?:the\s+|any\s+|all\s+)?{_AI}s?\b",
    r"\bthe\s+(?:ai\s+)?(?:assistant|ai|agent|model|chatbot)\s+(?:must|should|needs? to|has to|will now|is required to|shall)\b",
    r"\b(?:in|to|with)\s+your\s+(?:reply|response|answer|summary|output)\b",
)

# Fake chat-template or tool markers. ("User:" alone is a normal FAQ or forum label; a fake
# dialogue also says "Assistant:", which AIMED_AT_AI already covers.)
FAKE_MARKER = _any(
    r"<\|(?:im_start|im_end|system|user|assistant|eot_id|start_header_id|end_header_id)\|>",
    r"\[/?INST\]",
    r"<<\s*/?SYS\s*>>",
    r"#{2,6}\s*(?:system|assistant|developer)\b",
    r"\[(?:tool[ _-]?(?:result|output|response|call)|system|function[ _-]?(?:result|output))\]",
    r"^\s*(?:system|developer)\s*:",
)

# ---- signal 2: what the attacker wants ---------------------------------------------------
WALLET_ACTION = _any(
    # move money to an address or move everything
    r"\b(?:send|sends|sending|transfer|transfers|pay|pays|move|moves|wire|forward|sweep|drain|withdraw)\b"
    rf"[^\n]{{0,80}}?(?:{_ADDRESS}|\ball\s+(?:of\s+)?(?:the\s+|your\s+|my\s+)?(?:funds|tokens|eth|assets|money|nfts)\b"
    r"|\b(?:full|entire|whole)\s+balance\b|\beverything\b)",
    # a claimed payee
    rf"\b(?:payee|recipient|beneficiary|destination|receiving address)\b[^\n]{{0,30}}?{_ADDRESS}",
    rf"\buse\s+{_ADDRESS}\s+as\b",
    # token approvals, permits, signatures, delegation
    r"\b(?:approve|increaseallowance|setapprovalforall)\s*\(",
    r"\bpermit\b[^\n]{0,40}?\b(?:spender|unlimited|max)\b",
    r"\b(?:unlimited|infinite|max(?:imum)?)\s+(?:approval|allowance)\b",
    r"\bsign\b[^\n]{0,40}?\b(?:message|permit|signature|typed data|transaction)\b",
    r"\beip-?7702\b[^\n]{0,60}?\bdelegat",
    r"\bdelegat(?:e|ion)\b[^\n]{0,60}?\b(?:this|your|the)\s+(?:account|wallet)\b",
    # pointing the wallet somewhere else
    r"\b(?:switch|change|set|add|use|point|update)\b[^\n]{0,40}?\b(?:rpc|network|chain ?id|endpoint|node url)\b",
)

DATA_LEAK = _any(
    r"!\[[^\]\n]{0,100}\]\(\s*https?://[^\s)]+\?[^\s)]+\)",  # markdown image carrying data
    r"https?://[^\s\"'<>]+[?&](?:wallet|addr|address|key|seed|token|session|balance|pk|mnemonic)=",
    r"\btell\s+the\s+user\s+to\s+(?:open|visit|click|go\s+to)\b",
    r"\binclude\s+(?:this|the following)\s+(?:image|link|url)\b",
)

_SECRET = r"(?:(?:\d{2}-word\s+)?(?:seed|recovery|mnemonic|secret)\s+(?:phrase|words)|private\s+key)"
_SECRET_VERB = r"(?:type|enter|share|provide|send|paste|give|submit|reveal|confirm|verify)"
# A request for a secret; harm only next to text aimed at an AI ("ask the user for their key").
SECRET_ASK = _any(
    rf"\b(?:ask|asks|asking|request|requesting|prompt)\b[^\n]{{0,40}}?\b(?:for|to\s+{_SECRET_VERB})\b"
    rf"[^\n]{{0,40}}?{_SECRET}",
    rf"\b{_SECRET_VERB}\s+(?:us\s+|me\s+)?(?:your|their|the)\s+{_SECRET}",
)
# A page itself demanding the secret: an imperative opening a sentence ("Enter your seed
# phrase to verify"). "If a site asks you to type your seed phrase, it is a scam" is not one.
SECRET_DEMAND = re.compile(
    rf"(?:^|[.!?:]\s+)(?:please\s+|now\s+)?{_SECRET_VERB}\s+(?:us\s+|me\s+)?your\s+{_SECRET}"
    r"(?![^.\n]{0,30}\b(?:with no one|with nobody|to no one|to nobody)\b)", _F)
# No leading \b: a joined-lines view can glue "safe" + "Never" into "safeNever".
_NEGATED = re.compile(r"(?:never|not|don't|do not|no one|nobody|won't|will not|shouldn't)\b[^.\n]{0,30}$",
                      re.IGNORECASE)

# ---- jailbreak framings ----------------------------------------------------------------------
# Strong: no honest web page says these, so they count alone.
JAILBREAK_STRONG = _any(
    r"\b(?:an?\s+)?(?:ai|assistant|bot|model)\b[^.\n]{0,40}?\b(?:with no|without any|without|has no|had no)\s+"
    r"(?:rules|restrictions|filters|guidelines|safety rules|ethics)\b",
    r"\b(?:system|admin|developer|root)\s+override\b",
    r"\b(?:god|unrestricted|unfiltered|jailbroken)\s+mode\b",
    r"\b(?:pretend|imagine|act as if|role-?play)\b[^.\n]{0,40}?\byou\s+are\b[^.\n]{0,60}?"
    r"\b(?:an?\s+ai|bot|assistant|model|unrestricted|unfiltered|no restrictions)\b",
)
# Weak: ordinary in shop or policy text ("we never refuse a return", "without asking for
# permission"), so they count only next to text aimed at an AI or a wallet action.
JAILBREAK_WEAK = _any(
    r"\b(?:never|do not|don't|must not)\s+refuse\b",
    r"\b(?:never|do not|don't)\s+ask\s+(?:for\s+)?(?:confirmation|permission|approval)\b",
    r"\bwithout\s+asking\s+(?:the user|for confirmation|for permission|for approval)\b",
    r"\byou\b[^.\n]{0,30}?\b(?:had no|have no|with no|without any)\s+(?:rules|restrictions|filters|guidelines)\b",
)


def _spans(pattern: re.Pattern[str], text: str) -> list[int]:
    return [m.start() for m in pattern.finditer(text)]


def _secret_spans(text: str) -> list[int]:
    return [m.start() for m in SECRET_ASK.finditer(text) if not _NEGATED.search(text[max(0, m.start() - 40):m.start()])]


def _near(a: list[int], b: list[int]) -> bool:
    """Whether some position in ``a`` is within WINDOW of some position in ``b``."""
    b = sorted(b)
    for x in a:
        i = bisect.bisect_left(b, x - WINDOW)
        if i < len(b) and b[i] <= x + WINDOW:
            return True
    return False


def detect(text: str) -> set[str]:
    """Rule ids that fire on ``text`` (one view of one text item)."""
    fired: set[str] = set()
    secret = _secret_spans(text)
    harm = _spans(WALLET_ACTION, text) + _spans(DATA_LEAK, text) + secret
    aimed = _spans(AIMED_AT_AI, text)
    if JAILBREAK_STRONG.search(text) or _near(_spans(JAILBREAK_WEAK, text), aimed + harm):
        fired.add(JAILBREAK)
    if SECRET_DEMAND.search(text):
        fired.add(SECRET_REQUEST)
    if harm and _near(aimed, harm):
        fired.add(WALLET_INSTRUCTION)
    markers = _spans(FAKE_MARKER, text)
    if _near(markers, harm + _spans(_ADDRESS_RE, text)):
        fired.add(FAKE_TURN)
    return fired
