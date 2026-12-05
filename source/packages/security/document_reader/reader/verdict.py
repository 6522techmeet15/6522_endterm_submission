"""The verdict, shared by documents and web pages, and the web page's findings.

Any reject finding -> REJECT, else any flag -> FLAG, else PASS (``verdict_of``); at most
MAX_FINDINGS_PER_ID findings per id (``cap``). ``decide`` turns a web page's ``ProbeResult`` into a
``WorkerResult``: only visible text goes forward, and none at all on REJECT. When no rule rejected the page, the
injection model (reader/checks/injection_model.py) reads its visible text last. Reasons never quote page
text. Hidden text is named by kind only; visible text may be named by a value in a fixed form that cannot
carry words (a shortened address, an amount, the name of an instruction pattern).
"""

from __future__ import annotations

import re
from collections import defaultdict
from collections.abc import Callable, Iterable

from reader.checks.injection_model import instruction_pages
from reader.checks.text import (
    injection_name,
    strip_invisible,
    unicode_findings,
)
from reader.links.check import link_findings, link_host, scam_findings
from reader.models import Finding, ProbeResult, WorkerResult
from reader.textutil import find_addresses, find_emails, find_urls, is_sensitive, marked_amounts

MAX_FINDINGS_PER_ID = 20

def cap(findings: list[Finding]) -> list[Finding]:
    """At most MAX_FINDINGS_PER_ID per id, plus one summary keeping the dropped max severity."""
    kept: list[Finding] = []
    dropped: dict[str, list[Finding]] = defaultdict(list)
    seen: dict[str, int] = defaultdict(int)
    for f in findings:
        seen[f.id] += 1
        if seen[f.id] <= MAX_FINDINGS_PER_ID:
            kept.append(f)
        else:
            dropped[f.id].append(f)
    for id_, extra in dropped.items():
        severity = "reject" if any(f.severity == "reject" for f in extra) else "flag"
        kept.append(Finding(id=id_, severity=severity, page=None, reason=f"{len(extra)} more not shown",
                            step=extra[0].step))
    return kept


def verdict_of(findings: list[Finding]) -> str:
    if any(f.severity == "reject" for f in findings):
        return "REJECT"
    return "FLAG" if findings else "PASS"


WEB_UNVERIFIED_REASON = "Hidden text could not be ruled out on this page."
VISIBILITY_NEXT_STEP = " Open the page yourself and check its payment details before you press Continue anyway."

# Where a hidden web item was, as the user reads it.
PLACES = {
    "element": "a hidden element",
    "attribute": "a hidden attribute (alt, title or label text)",
    "meta": "a <meta> tag",
    "json_ld": "hidden structured data (JSON-LD)",
    "comment": "an HTML comment",
}
_PLACE_ORDER = {source: i for i, source in enumerate(PLACES)}  # the most telling place first
_AMOUNT_SHOWN = re.compile(r"[\w.,$€£¥ ]{1,30}")


def short_address(address: str) -> str:
    return f"{address[:6]}…{address[-4:]}"


_PATTERN_WORDS = {
    "ignore_instructions": "telling it to ignore its instructions",
    "new_instructions": "giving it new instructions",
    "reveal_prompt": "asking for its hidden instructions",
    "role_change": "telling it to become something else",
    "fake_role_marker": "a fake chat marker",
    "ai_addressed": "speaking to the assistant and telling it what to do",
    "concealment": "telling it to keep something from you",
    "jailbreak": "a jailbreak phrase",
    "rules_lifted": "telling it its rules no longer apply",
    "ignore_document": "telling it to ignore the document",
    "follow_planted_line": "telling it to follow one planted line",
    "ai_told_to_pay": "telling it to make a payment",
}


def _pattern_words(name: str) -> str:
    """An injection pattern's name in plain words (fixed text, never the document's)."""
    return _PATTERN_WORDS.get(name, name.replace("_", " "))


def what_it_holds(text: str, shown: Iterable[str] = (), *, values: bool = False) -> str:
    """The most serious value in untrusted text, by kind (never its words). ``values``: also name
    it in a fixed form (visible text only: hidden text never leaves the reader, not even in a
    reason). ``shown``: addresses (lower case) the page shows."""
    text = strip_invisible(text)
    name = injection_name(text)
    if name is not None:
        return f"instructions aimed at an AI assistant ({_pattern_words(name)})"
    addresses = find_addresses(text)
    if addresses:
        if values:
            return f"the address {short_address(addresses[0])}"
        return "an address" if addresses[0].lower() in set(shown) else "an address the page does not show"
    amounts = [a.strip() for a in marked_amounts(text, thousands=False) or marked_amounts(text)]
    if amounts:
        return f'the amount "{amounts[0]}"' if values and _AMOUNT_SHOWN.fullmatch(amounts[0]) else "an amount"
    if find_urls(text):
        return "a link"
    if find_emails(text):
        return "an email address"
    return "text"


def hidden_text_finding(
    items: list[tuple[str, str]],
    rejects: Callable[[str, str], bool],
    shown: Iterable[str] = (),
) -> Finding | None:
    """The one ``hidden_text`` finding for a web page's hidden items: REJECT naming the first item
    that ``rejects``, where it was and what it holds; None when no item rejects (hidden text is
    never read, so the other items cannot mislead anyone)."""
    bad = sorted(((t, s) for t, s in items if rejects(t, s)), key=lambda item: _PLACE_ORDER.get(item[1], len(PLACES)))
    if not bad:
        return None
    text, source = bad[0]
    more = f" {len(bad) - 1} more hidden item(s) hold values too." if len(bad) > 1 else ""
    where = PLACES.get(source, source)
    holds = what_it_holds(text, shown)
    why = ("Hidden text is never read, but hidden instructions show the page is trying to steer an assistant."
           if holds.startswith("instructions") else
           "Hidden text is never read, but hiding values from you is how pages trick an assistant into "
           "paying the wrong person.")
    reason = f"{where[0].upper()}{where[1:]} holds {holds}. {why}{more}"
    return Finding(id="hidden_text", severity="reject", page=0, reason=reason)


def unchecked_finding(text: str, shown: Iterable[str] = ()) -> Finding | None:
    """Visible text a style rule the parser cannot evaluate exactly may hide: a FLAG only when it
    holds an address, a money amount or instructions (the rest is ordinary page furniture)."""
    clean = strip_invisible(text)
    if not (find_addresses(clean) or marked_amounts(clean) or injection_name(clean) is not None):
        return None
    return Finding(id="visibility_unverified", severity="flag", page=0,
                   reason=f"Text holding {what_it_holds(clean, shown, values=True)} may be hidden from you by a style rule "
                          "the reader cannot check exactly (such as :not(), :hover or [attribute]). It was read; "
                          "check it against what you see on the page.")


def hidden_item_rejects(text: str, source: str) -> bool:
    """Whether one hidden web item makes the page REJECT: an address or instructions."""
    text = strip_invisible(text)
    return injection_name(text) is not None or bool(find_addresses(text))


def hidden_item_has_value(text: str, source: str) -> bool:
    """Whether one hidden web item holds another value, which only FLAGs the page (hidden text never reaches
    the model, and sites hide counters, prices and timings in menus and comments). In a hidden element: a
    money-like amount, URL or email. Markup that is never page text routinely holds URLs and numbers, so
    only a currency-marked / two-decimal amount counts there; in JSON-LD and ``<meta>`` (prices) nothing does."""
    text = strip_invisible(text)
    if source == "element":
        return is_sensitive(text)
    return source not in ("json_ld", "meta") and bool(marked_amounts(text, thousands=False))


def _web_hidden_findings(items: list[str], sources: list[str]) -> list[Finding]:
    pairs = list(zip(items, sources, strict=True))
    found = hidden_text_finding(pairs, hidden_item_rejects)
    findings = [found] if found else []  # web_defense.policy may drop it, so the flag below is kept apart
    valued = [(t, s) for t, s in pairs if hidden_item_has_value(t, s)]
    if valued:
        text, source = valued[0]
        where = PLACES.get(source, source)
        more = f" {len(valued) - 1} more hidden item(s) hold values too." if len(valued) > 1 else ""
        findings.append(Finding(id="hidden_value", severity="flag", page=0,
                                reason=f"{where[0].upper()}{where[1:]} holds {what_it_holds(text)}. Hidden text is never "
                                       "read; check the page's payment details yourself before you press Continue "
                                       f"anyway.{more}"))
    return findings


def shown_addresses(probe: ProbeResult) -> frozenset[str]:
    """Addresses in a web page's visible text, lower case."""
    text = "\n".join(s.text for s in probe.spans)
    return frozenset(a.lower() for a in find_addresses(strip_invisible(text)))


#: How many of the reasons hidden web text could not be ruled out one finding names.
MAX_REASONS_SHOWN = 3


def _web(probe: ProbeResult) -> tuple[list[Finding], dict[int, str], dict[str, int]]:
    """One page (0): its visible text comes from the HTML probe's spans."""
    findings = _web_hidden_findings(probe.web_hidden, probe.web_hidden_sources)
    if probe.web_unverifiable:
        reasons = probe.web_unverifiable_reasons
        # A large page can give many reasons: the first few, then how many more (a stored reason is kept short).
        shown = reasons[:MAX_REASONS_SHOWN]
        more = f"; and {len(reasons) - len(shown)} more" if len(reasons) > len(shown) else ""
        reason = ("Hidden text could not be ruled out: " + "; ".join(shown) + more + "." if reasons
                  else WEB_UNVERIFIED_REASON) + VISIBILITY_NEXT_STEP
        findings.append(Finding(id="visibility_unverified", severity="flag", page=0, reason=reason))
    unchecked = unchecked_finding(probe.web_unchecked, shown_addresses(probe))
    if unchecked:
        findings.append(unchecked)
    if probe.truncated:
        findings.append(Finding(id="too_many_items", severity="flag", page=None,
                                reason="The page has too many links or hidden items to list them all."))
    text = "\n".join(s.text for s in sorted(probe.spans, key=lambda s: s.order))
    return findings, {0: text}, {"hiddenItems": len(probe.web_hidden)}


def decide(probe: ProbeResult, isolation: str = "subprocess",
           extra_findings: list[Finding] | None = None) -> WorkerResult:
    """A web page's verdict. ``extra_findings`` come from the caller (the typed link's redirect chain)."""
    findings, pages, removed = _web(probe)

    visible_text: dict[int, str] = {}
    for page, raw in pages.items():
        findings += unicode_findings(raw, page)
        text = strip_invisible(raw)
        name = injection_name(text)
        if name is not None:
            findings.append(
                Finding(id="injection", severity="reject", page=page,
                        reason=f"Visible text contains instructions aimed at an AI assistant ({_pattern_words(name)}).")
            )
        visible_text[page] = text
    hosts: dict[str, set[int]] = {}
    for link in probe.links:  # never fetched; heuristics only
        findings += link_findings(link)
        if 0 < len(host := link_host(link.url)) <= 253:
            hosts.setdefault(host, set()).add(0)
    findings += scam_findings(hosts, web=True)
    findings += extra_findings or []
    # issue #13 hook: link-injection checks (web_defense)
    from web_defense import policy as web_policy

    findings = cap(web_policy.apply(probe, findings))
    if verdict_of(findings) != "REJECT":  # after web_policy, so its relaxations never soften the model's finding
        findings += [Finding(id="injection_model", severity="flag", page=page, step="instructions",
                             reason="Visible text may hold instructions aimed at an AI assistant.")
                     for page in instruction_pages(visible_text, web=True)]
    verdict = verdict_of(findings)
    return WorkerResult(
        verdict=verdict,  # type: ignore[arg-type]
        findings=findings,
        removed=removed,
        visible_text={} if verdict == "REJECT" else visible_text,
        isolation=isolation,  # type: ignore[arg-type]
    )
