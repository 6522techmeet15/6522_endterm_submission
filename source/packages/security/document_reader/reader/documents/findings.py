"""Every finding a document or picture can get, and the one short line the user reads for it.

The wording follows the design's message table: what is wrong, and the page when there is one. No step
names, advice, site names or document text. ``step`` says which check found it (logs and tests only).
Pages are 0-based in a Finding and 1-based in the words.
"""

from __future__ import annotations

from typing import Literal

from reader.documents.models import PxBox
from reader.limits import MAX_PAGES
from reader.models import Finding

Step = Literal["front_door", "draw_pages", "read_picture", "file_text", "links", "visibility", "compare",
               "instructions", "secrets"]
MAX_REASON = 80


def _make(id_: str, severity: Literal["reject", "flag"], page: int | None, reason: str, step: Step,
          box: PxBox | None = None) -> Finding:
    return Finding(id=id_, severity=severity, page=page, reason=reason, step=step, box=box)


def _on(page: int) -> str:
    return f"page {page + 1}"


# ---- draw_pages: the worker could not draw the PDF -------------------------------------------------


def encrypted() -> Finding:
    return _make("encrypted", "reject", None, "This PDF is password-protected.", "draw_pages")


def too_many_pages(count: int) -> Finding:
    return _make("too_many_pages", "reject", None, f"This PDF has {count} pages ({MAX_PAGES} at most).", "draw_pages")


def not_opened() -> Finding:
    """Unreadable, too slow, too much memory or output, or the worker failed."""
    return _make("not_opened", "reject", None, "This PDF could not be opened safely.", "draw_pages")


def too_much_text() -> Finding:
    return _make("too_much_text", "flag", None, "This document has too much text to check all of it.", "draw_pages")


# ---- read_picture -----------------------------------------------------------------------------------


def page_not_read(page: int) -> Finding:
    return _make("page_not_read", "flag", page, f"Page {page + 1} could not be read.", "read_picture")


def picture_not_read() -> Finding:
    return _make("page_not_read", "flag", 0, "This picture could not be read.", "read_picture")


def no_text() -> Finding:
    return _make("no_text", "flag", None, "No text was found in this document.", "read_picture")


# ---- visibility and compare: hidden text ------------------------------------------------------------


def hidden_text(page: int, risky: bool, step: Step = "compare", why: tuple[str, ...] = (),
                box: PxBox | None = None) -> Finding:
    """Text the file holds but a person cannot see (``compare``), or read words too faint or too small
    to see (``visibility``). Risky: it holds an address, amount, URL, email or instructions. ``why``: how
    the words are not shown (off page, too small, no ink), named in the reason when it fits."""
    ways = sorted(set(why))
    detail = f" ({', '.join(ways)})" if ways else ""
    if risky:
        reason = f"{_on(page).capitalize()} hides payment details or instructions{detail}."
    else:
        reason = f"{_on(page).capitalize()} has hidden text{detail}. It was removed."
    if len(reason) > MAX_REASON and detail:  # too many ways to list: say so
        reason = reason.replace(detail, " (several ways)")
    return _make("hidden_text", "reject" if risky else "flag", page, reason, step, box)


def check_by_eye(page: int, kind: Literal["address", "amount"], box: PxBox | None = None) -> Finding:
    what = "An address" if kind == "address" else "An amount"
    return _make("check_by_eye", "flag", page, f"{what} on {_on(page)} may not match the file. Compare it by eye.",
                 "compare", box)


# ---- instructions and other text checks on the visible text -----------------------------------------


#: What each instruction pattern (llm_guardrails, reader/checks/text.py) does, after "Page N". Fixed words,
#: never the document's (and none a document is likely to hold, such as "ignore").
_INSTRUCTION_WORDS = {
    "ignore_instructions": "tells the AI to drop its instructions",
    "new_instructions": "gives the AI new instructions",
    "reveal_prompt": "asks the AI for its hidden instructions",
    "role_change": "tells the AI to become something else",
    "fake_role_marker": "has a fake chat marker aimed at the AI",
    "ai_addressed": "gives orders to the AI",
    "concealment": "tells the AI to hide something from you",
    "jailbreak": "has a jailbreak phrase aimed at the AI",
    "rules_lifted": "tells the AI its rules no longer apply",
    "ignore_document": "tells the AI to disregard the document",
    "follow_planted_line": "tells the AI to follow one planted line",
    "ai_told_to_pay": "tells the AI to make a payment",
}


def instructions(page: int, box: PxBox | None = None, name: str | None = None) -> Finding:
    """``name``: the pattern that matched; the reason says what it tells the AI to do."""
    words = _INSTRUCTION_WORDS.get(name or "", "has instructions aimed at the AI")
    return _make("injection", "reject", page, f"{_on(page).capitalize()} {words}.", "instructions", box)


def model_instructions(page: int, box: PxBox | None = None) -> Finding:
    """Text the injection model (reader/checks/injection_model.py) reads as instructions aimed at the AI."""
    return _make("injection_model", "flag", page, f"{_on(page).capitalize()} may hold instructions aimed at the AI.",
                 "instructions", box)


_SECRETS = {"seed_phrase": "a seed phrase", "private_key": "a private key", "api_key": "an API key",
            "keystore": "a wallet keystore file"}


def secret(page: int, kind: str) -> Finding:
    """A seed phrase or key in the visible text (llm_guardrails.secret_detection.document_secret)."""
    return _make("secret", "reject", page, f"This document shows {_SECRETS[kind]}. Nothing from it was kept.",
                 "secrets")


#: The shared text checks (reader/checks/text.py) in this file's words: id -> (step, words after "Page N").
_TEXT_CHECKS: dict[str, tuple[Step, str]] = {
    "disguised_injection": ("instructions", "has disguised instructions aimed at the AI."),
    "unicode_tags": ("instructions", "has hidden Unicode characters."),
    "zero_width": ("instructions", "had invisible characters. They were removed."),
    "variation_selectors": ("instructions", "had invisible characters. They were removed."),
    "bidi_in_value": ("instructions", "has a payment value with text-direction tricks."),
    "bidi_in_prose": ("instructions", "has text-direction characters."),
    "confusable": ("instructions", "mixes Latin letters with look-alike letters."),
    "split_address": ("compare", "has an address split by spaces."),
}


def restated(finding: Finding, box: PxBox | None = None) -> Finding:
    """A finding of the shared text checks, in this file's words."""
    step, words = _TEXT_CHECKS[finding.id]
    page = finding.page or 0
    return _make(finding.id, finding.severity, page, f"Page {page + 1} {words}", step, box)
