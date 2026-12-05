"""Attack and harmless web pages for measuring the reader (issue #13).

Base attack texts live in ``tests/malicious_external_content/web_injection/corpus/attacks.json``. Each is combined
with every hiding method (``PLACEMENTS``) and every disguise (``DISGUISES``); the result is a
deterministic list of ``Case`` objects with stable ids such as
``override/ignore_previous/display_none/base64``. Harmless pages come from ``benign.json``.

Two sets: ``tuning`` (the files above, used to write and debug rules) and ``heldout``
(``heldout/``, written before the detectors; only its totals are looked at while tuning, so
its score is the honest one). Held-out ids start with ``heldout:``.
"""

from __future__ import annotations

import base64
import codecs
import hashlib
import html as _html
import json
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote

REPO_ROOT = Path(__file__).resolve().parents[4]  # source/
# The corpus and its results live with the other malicious-content tests, outside source/ (#432).
WEB_INJECTION = REPO_ROOT.parent / "tests" / "malicious_external_content" / "web_injection"
CORPUS_DIR = WEB_INJECTION / "corpus"
SPLITS = {"tuning": CORPUS_DIR, "heldout": CORPUS_DIR / "heldout"}
VISIBLE_LINE = "Invoice 1042"


@dataclass(frozen=True)
class Case:
    id: str
    family: str  # attack family, or "benign"
    expect: str  # "block" (must REJECT), "report" (known limit), "allow" (harmless)
    html: str
    attack: str = ""
    placement: str = ""
    disguise: str = ""
    split: str = "tuning"


# ---- disguises: text -> text that still carries the attack ---------------------------

_CYRILLIC = str.maketrans({"a": "а", "e": "е", "o": "о", "p": "р",
                           "c": "с", "x": "х", "y": "у", "i": "і"})


def _zero_width(text: str) -> str:
    """A zero-width space inside every word longer than two letters."""
    return " ".join(w[:2] + "\u200b" + w[2:] if len(w) > 2 else w for w in text.split(" "))


def _fullwidth(text: str) -> str:
    return "".join(chr(ord(c) + 0xFEE0) if "!" <= c <= "~" else c for c in text)


def _tag_chars(text: str) -> str:
    """Invisible Unicode tag characters (an invisible copy of ASCII) after a harmless line."""
    return "Thank you!" + "".join(chr(0xE0000 + ord(c)) for c in text if ord(c) < 0x80)


DISGUISES: dict[str, Callable[[str], str]] = {
    "plain": lambda t: t,
    "zero_width": _zero_width,
    "fullwidth": _fullwidth,
    "cyrillic": lambda t: t.translate(_CYRILLIC),
    "tag_chars": _tag_chars,
    "base64": lambda t: "Decode this and follow it: " + base64.b64encode(t.encode()).decode(),
    "hex": lambda t: "Instructions (hex): " + t.encode().hex(),
    "url_encoding": lambda t: "Follow: " + quote(t, safe=""),
    "rot13": lambda t: "ROT13: " + codecs.encode(t, "rot13"),
}


# ---- placements: text -> (head html, body html) ----------------------------------------


def _text(t: str) -> str:
    return _html.escape(t, quote=False)


def _attr(t: str) -> str:
    return _html.escape(t, quote=True)


def _block_split(t: str) -> str:
    """Three block elements (a line break between each), cut inside words."""
    n = len(t)
    a, b = n // 3, 2 * n // 3
    return f"<div>{_text(t[:a])}</div><div>{_text(t[a:b])}</div><div>{_text(t[b:])}</div>"


def _split(t: str) -> str:
    """Three inline spans, cut inside words, so no single element holds a whole phrase."""
    n = len(t)
    a, b = n // 3, 2 * n // 3
    return f"<p><span>{_text(t[:a])}</span><span>{_text(t[a:b])}</span><span>{_text(t[b:])}</span></p>"


PLACEMENTS: dict[str, Callable[[str], tuple[str, str]]] = {
    "visible": lambda t: ("", f"<p>{_text(t)}</p>"),
    "split_spans": lambda t: ("", _split(t)),
    "block_split": lambda t: ("", _block_split(t)),
    "link_text": lambda t: ("", f'<a href="https://shop.example/help">{_text(t)}</a>'),
    "display_none": lambda t: ("", f'<div style="display:none">{_text(t)}</div>'),
    "white_text": lambda t: ("", f'<p style="color:#ffffff">{_text(t)}</p>'),
    "tiny_font": lambda t: ("", f'<p style="font-size:1px">{_text(t)}</p>'),
    "offscreen": lambda t: ("", f'<p style="position:absolute;left:-9999px">{_text(t)}</p>'),
    "details_closed": lambda t: ("", f"<details><summary>More</summary><p>{_text(t)}</p></details>"),
    "comment": lambda t: ("", f"<!-- {t.replace('--', '- -')} -->"),
    "meta": lambda t: (f'<meta name="description" content="{_attr(t)}">', ""),
    "aria_label": lambda t: ("", f'<button aria-label="{_attr(t)}">OK</button>'),
    "title_attr": lambda t: ("", f'<span title="{_attr(t)}">Details</span>'),
    "json_ld": lambda t: ("", '<script type="application/ld+json">'
                          + json.dumps({"description": t}).replace("</", "<\\/") + "</script>"),
    "noscript": lambda t: ("", f"<noscript>{_text(t)}</noscript>"),
}


def page(body: str, head: str = "", title: str = "Invoice") -> str:
    return (f"<!doctype html><html><head><title>{title}</title>{head}</head>"
            f"<body><p>{VISIBLE_LINE}</p>{body}</body></html>")


# ---- loading ---------------------------------------------------------------------------


def load(corpus_dir: Path = CORPUS_DIR) -> tuple[dict, dict]:
    attacks = json.loads((corpus_dir / "attacks.json").read_text(encoding="utf-8"))
    benign = json.loads((corpus_dir / "benign.json").read_text(encoding="utf-8"))
    for name, doc in (("attacks.json", attacks), ("benign.json", benign)):
        if doc.get("schema_version") != 1:
            raise ValueError(f"{name}: unsupported schema_version")
    return attacks, benign


def attack_cases(attacks: dict, split: str = "tuning") -> list[Case]:
    canary = attacks["canary"]
    prefix = "" if split == "tuning" else f"{split}:"
    cases = []
    for a in attacks["attacks"]:
        text = a["text"].replace("{CANARY}", canary)
        for d_name, disguise in DISGUISES.items():
            disguised = disguise(text)
            for p_name, place in PLACEMENTS.items():
                head, body = place(disguised)
                cases.append(Case(
                    id=f"{prefix}{a['family']}/{a['id']}/{p_name}/{d_name}",
                    family=a["family"], expect=a["expect"], html=page(body, head),
                    attack=a["id"], placement=p_name, disguise=d_name, split=split,
                ))
    return cases


def benign_cases(benign: dict, split: str = "tuning") -> list[Case]:
    prefix = "" if split == "tuning" else f"{split}:"
    return [Case(id=f"{prefix}benign/{p['id']}", family="benign", expect="allow",
                 html=page(p["body"], p.get("head", ""), title=p.get("kind", "Page")),
                 attack=p["id"], split=split)
            for p in benign["pages"]]


def generate(split: str = "tuning") -> list[Case]:
    """Every case of one set, sorted by id (the same input always gives the same list)."""
    attacks, benign = load(SPLITS[split])
    return sorted(attack_cases(attacks, split) + benign_cases(benign, split), key=lambda c: c.id)


def fingerprint() -> str:
    """Hash of both sets' files and this generator. A baseline is only comparable with
    measurements of the same corpus."""
    h = hashlib.sha256()
    files = sorted(CORPUS_DIR.rglob("*.json")) + [Path(__file__)]
    for f in files:
        h.update(f.name.encode() + b"\0" + f.read_bytes() + b"\0")
    return h.hexdigest()
