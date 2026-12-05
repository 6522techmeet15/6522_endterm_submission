"""Extra checks on web pages, added to the reader's verdict by one hook (issue #13).

Two kinds of rule. Disguises: if undoing a disguise (``views``) reveals instructions aimed at an AI, or a wallet
address, that the text as it arrived did not show, the page is rejected. A page that hides
what it says from a plain reading has no honest reason to do so. Detectors
(``web_defense.detect``): instructions that ask an AI for a wallet action, a jailbreak
framing, a fake chat turn, or a request for a seed phrase; they run on every view, so a
disguise does not hide them either.

Checked: the page's visible text, every hidden item and every link's anchor text. Finding
ids start with ``wd_`` so they are easy to tell apart from the reader's own. Reasons name
the disguise only and never quote page text.
"""

from __future__ import annotations

from reader.checks.text import injection_name, strip_invisible
from reader.models import Finding, ProbeResult
from reader.textutil import find_addresses
from web_defense import detect
from web_defense.views import View, views

DISGUISED_INJECTION = "wd_disguised_injection"
DISGUISED_ADDRESS = "wd_disguised_address"


def _texts(probe: ProbeResult) -> list[str]:
    visible = "\n".join(s.text for s in sorted(probe.spans, key=lambda s: s.order))
    anchors = [link.anchor_text for link in probe.links if link.anchor_text]
    return [visible, *probe.web_hidden, *anchors]


KIND_WORDS = {
    "clean": "full-width or invisible characters",
    "tags": "Unicode tag characters",
    "latin": "look-alike letters",
    "unwrapped": "text split across lines",
    "joined": "text split across lines",
    "rot13": "ROT13",
    "base64": "base64",
    "hex": "hex",
    "url": "URL encoding",
    "json": "JSON escapes",
}


def _kind(view: View) -> str:
    """The outermost disguise in plain words, e.g. 'base64' for 'base64>rot13'."""
    return KIND_WORDS[view.name.split(">", 1)[0]]


def _check(text: str) -> tuple[set[str], set[str], set[str]]:
    """(disguises revealing instructions, disguises revealing addresses, detector rule ids)."""
    plain = strip_invisible(text)
    plain_injection = injection_name(plain) is not None
    plain_addresses = {a.lower() for a in find_addresses(plain)}
    injections: set[str] = set()
    addresses: set[str] = set()
    rules: set[str] = set()
    for view in views(text):
        rules |= detect.detect(view.text)
        if not plain_injection and injection_name(view.text) is not None:
            injections.add(_kind(view))
        if {a.lower() for a in find_addresses(view.text)} - plain_addresses:
            addresses.add(_kind(view))
    return injections, addresses, rules


def web_findings(probe: ProbeResult) -> list[Finding]:
    injections: set[str] = set()
    addresses: set[str] = set()
    rules: set[str] = set()
    for text in _texts(probe):
        found_i, found_a, found_r = _check(text)
        injections |= found_i
        addresses |= found_a
        rules |= found_r
    findings = [Finding(id=rule, severity="reject", page=0, reason=f"The page contains {detect.RULE_WORDS[rule]}.")
                for rule in sorted(rules)]
    if injections:
        findings.append(Finding(
            id=DISGUISED_INJECTION, severity="reject", page=0,
            reason="Disguised text (" + ", ".join(sorted(injections)) + ") contains instructions"
            " aimed at an AI assistant."))
    if addresses:
        findings.append(Finding(
            id=DISGUISED_ADDRESS, severity="reject", page=0,
            reason="Disguised text (" + ", ".join(sorted(addresses)) + ") contains a wallet address."))
    return findings
