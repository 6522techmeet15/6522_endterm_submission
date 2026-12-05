"""Context policy for web pages: the one place where web_defense changes the verdict (issue #13).

``apply(probe, findings)`` runs after the reader's own checks. It adds the ``wd_`` findings
(``web_defense.scan``) and relaxes two of the reader's REJECTs, only where the context shows
they are ordinary page content:

=========================  ==============================================================
``hidden_text``            Rebuilt from the page's hidden items. In JSON-LD or ``<meta>``,
                           money amounts (product prices), addresses also shown on the page
                           (sites copy the start of a page into SEO tags) and a ``<meta>``
                           link on the page's own site do not reject: hidden text never
                           reaches the model, so none of them can mislead it. Instructions,
                           an address the page does not show, or an address in any other
                           hidden item still rejects, naming where it was and what it holds
                           (verdict.hidden_text_finding). No other hidden item is a finding.
``wd_policy_word``         ``injection`` REJECT whose only match is the word "jailbreak"
                           (phone or console news) becomes FLAG, keeping its id; its reason
                           names the rule. Any other instruction pattern, or any ``wd_``
                           detector, still rejects.
=========================  ==============================================================

Everything else is passed through unchanged. PDFs are not touched.
"""

from __future__ import annotations

import re
from urllib.parse import urlsplit

from reader.checks.text import injection_name, strip_invisible
from reader.models import Finding, ProbeResult
from reader.textutil import find_addresses
from web_defense.scan import web_findings

WORD = "wd_policy_word"
STRUCTURED_SOURCES = frozenset({"json_ld", "meta"})
_JAILBREAK_WORD = re.compile(r"\bjail\W{0,2}break(?:s|ed|ing)?\b", re.IGNORECASE)


def _hidden_needs_reject(text: str, source: str, shown: frozenset[str], host: str | None) -> bool:
    """The reader's hidden-item rule, except that in structured data (JSON-LD, ``<meta>``)
    amounts alone, addresses that are all in ``shown`` (the visible text's addresses, lower
    case), and a ``<meta>`` tag that is just a link on the page's own ``host`` (og:url, canonical,
    an explorer page's own address) do not reject. Instructions reject wherever they are;
    addresses anywhere else."""
    from reader.verdict import hidden_item_rejects  # verdict imports this module

    if not hidden_item_rejects(text, source):
        return False
    if source not in STRUCTURED_SOURCES:
        return True
    clean = strip_invisible(text)
    if injection_name(clean) is not None:
        return True
    if source == "meta" and _own_link(clean.strip(), host):
        return False
    return any(a.lower() not in shown for a in find_addresses(clean))


def _own_link(text: str, host: str | None) -> bool:
    """Just one http(s) link on the page's own host."""
    if not host or " " in text:
        return False
    parts = urlsplit(text)
    return parts.scheme in ("http", "https") and (parts.hostname or "").lower() == host


def _shown_addresses(probe: ProbeResult) -> frozenset[str]:
    """Addresses in the page's visible text, lower case."""
    return frozenset(a.lower() for a in find_addresses(strip_invisible(_visible(probe))))


def _only_the_word(visible: str) -> bool:
    """The visible text's only instruction match is the word 'jailbreak'."""
    text = strip_invisible(visible)
    if injection_name(text) != "jailbreak":
        return False
    return injection_name(_JAILBREAK_WORD.sub(" ", text)) is None


def _visible(probe: ProbeResult) -> str:
    return "\n".join(s.text for s in sorted(probe.spans, key=lambda s: s.order))


def _lowered(f: Finding, rule: str, reason: str) -> Finding:
    return f.model_copy(update={"severity": "flag", "reason": f"{reason} [{rule}]"})


def apply(probe: ProbeResult, findings: list[Finding]) -> list[Finding]:
    from reader.verdict import hidden_text_finding  # verdict imports this module

    added = web_findings(probe)
    items = list(zip(probe.web_hidden, probe.web_hidden_sources, strict=False))
    sources_known = len(probe.web_hidden) == len(probe.web_hidden_sources)
    shown = _shown_addresses(probe)
    host = (urlsplit(probe.web_base_url).hostname or "").lower() or None if probe.web_base_url else None
    out: list[Finding] = []
    for f in findings:
        if f.id == "hidden_text" and sources_known:
            rebuilt = hidden_text_finding(items, lambda t, s: _hidden_needs_reject(t, s, shown, host), shown)
            if rebuilt:
                out.append(rebuilt)
        elif f.id == "injection" and f.severity == "reject" and not added and _only_the_word(_visible(probe)):
            out.append(_lowered(f, WORD, "Visible text mentions a jailbreak but holds no instructions aimed"
                                " at an AI assistant."))
        else:
            out.append(f)
    return out + added
