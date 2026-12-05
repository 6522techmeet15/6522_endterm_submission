"""CSS for the HTML hidden-content parser (reader/web/html_core.py): which styles hide text, and
which colours text and background get.

It runs inside the WebAssembly sandbox with html_core, so the same rule holds: standard library plus
``reader.colour`` only (reader/wasm.py GUEST_FILES lists this file).
"""

from __future__ import annotations

import re
from html.parser import HTMLParser
from urllib.parse import urljoin

from reader.colour import Rgb
from reader.web.css_named_colours import CSS_NAMED_COLOURS

_VOID = frozenset({
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param",
    "source", "track", "wbr",
})
_BLOCK = frozenset({
    "address", "article", "aside", "blockquote", "br", "dd", "div", "dl", "dt", "fieldset",
    "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header",
    "hr", "li", "main", "nav", "ol", "p", "pre", "section", "table", "td", "th", "title", "tr", "ul",
})
_HIDDEN_ATTRS = ("alt", "title", "aria-label")
_UNVERIFIABLE_EMBEDS = frozenset({"iframe", "frame", "object", "embed"})
# <meta> names whose content is configuration, not prose.
_TECHNICAL_META = frozenset({
    "viewport", "theme-color", "color-scheme", "referrer", "robots", "format-detection",
})
_PSEUDO_ELEMENT = re.compile(r"::?(?:before|after|marker|placeholder|selection|first-letter|first-line)\b", re.I)
_NAME = r"(?:\\[^\n]|[\w-])+"  # identifier, CSS escapes allowed (e.g. Tailwind ".md\:hidden")
_COMPOUND = re.compile(rf"(\*|[a-z][a-z0-9-]*)?((?:[.#]{_NAME})*)", re.I)
_LENGTH = re.compile(r"(-?\d*\.?\d+)\s*([a-z%]*)")
_IMPORTANT = re.compile(r"!\s*important\s*$")
_OFF = -1000.0


def _number(value: str) -> tuple[float, str] | None:
    m = _LENGTH.fullmatch(value.strip())
    return (float(m.group(1)), m.group(2).lower()) if m else None


def _unescape(name: str) -> str:
    """CSS escapes in a selector name: ``\\3A `` (hex) or ``\\:`` (literal)."""
    return re.sub(
        r"\\([0-9a-fA-F]{1,6})\s?|\\(.)",
        lambda m: chr(int(m.group(1), 16)) if m.group(1) else m.group(2),
        name,
    )


def mask_css(text: str) -> tuple[str, bool]:
    """Remove comments and blank string contents, aware of CSS strings.

    ``/*``, ``;``, ``{`` or ``}`` inside a quoted string are text, not syntax, so
    each string becomes an empty ``""``. Backslash escapes are honoured inside and
    outside strings. Returns (masked text, malformed): an unterminated string
    makes the result untrustworthy, so callers mark the page unverifiable.
    """
    out: list[str] = []
    malformed = False
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        if c == "\\":
            out.append(text[i:i + 2])
            i += 2
        elif c in "\"'":
            j = i + 1
            while j < n and text[j] != c and text[j] != "\n":
                j += 2 if text[j] == "\\" else 1
            if j >= n or text[j] != c:
                malformed = True  # unterminated: a browser ends it at the newline
            out.append('""')
            i = j + 1
        elif text.startswith("/*", i):
            end = text.find("*/", i + 2)
            i = n if end < 0 else end + 2  # an unclosed comment runs to the end
            out.append(" ")
        else:
            out.append(c)
            i += 1
    return "".join(out), malformed


def _split_declarations(text: str) -> list[tuple[str, str]]:
    """(property, value) pairs; ``;`` inside strings or parentheses does not split."""
    masked, _ = mask_css(text)
    decls, depth, start = [], 0, 0
    for i, c in enumerate(masked):
        if c == "(":
            depth += 1
        elif c == ")":
            depth = max(depth - 1, 0)
        elif c == ";" and depth == 0:
            decls.append(masked[start:i])
            start = i + 1
    decls.append(masked[start:])
    out = []
    for decl in decls:
        name, sep, value = decl.partition(":")
        if sep:
            out.append((name.strip().lower(), value.strip()))
    return out


def has_escape(text: str) -> bool:
    """A backslash in a declaration (``d\\isplay:none``) we do not decode; ``content``
    values (icon fonts, quotes) are exempt because they do not affect visibility."""
    return any("\\" in name or ("\\" in value and name != "content")
               for name, value in _split_declarations(text))


def _declarations(text: str) -> dict[str, str]:
    """Property -> value. Later declarations win, except over an ``!important`` one."""
    out: dict[str, str] = {}
    important: set[str] = set()
    for name, value in _split_declarations(text):
        value = value.lower()
        is_important = _IMPORTANT.search(value) is not None
        value = _IMPORTANT.sub("", value).strip()
        if name in important and not is_important:
            continue
        out[name] = value
        if is_important:
            important.add(name)
    return out


def _far_negative(value: str) -> bool:
    n = _number(value)
    # A full viewport or more: "margin-left: -50vw" is the usual full-width layout trick, not hiding.
    return n is not None and (
        n[0] <= _OFF
        or (n[1] in ("em", "rem") and n[0] <= -50)
        or (n[1] in ("vw", "vh", "vmin", "vmax", "svw", "lvw", "dvw", "svh", "lvh", "dvh", "%") and n[0] <= -100)
    )


def _fraction(value: str) -> float | None:
    """A number or percentage as a fraction (``50%`` -> 0.5)."""
    n = _number(value)
    if n is None or n[1] not in ("", "%"):
        return None
    return n[0] / 100 if n[1] == "%" else n[0]


def _zero(value: str) -> bool:
    n = _number(value)
    return n is not None and n[0] == 0


def _no_room(value: str) -> bool:
    """Zero in any unit, or at most 1px: too small to show a line of text."""
    n = _number(value)
    return n is not None and (n[0] == 0 or (n[1] in ("px", "") and n[0] <= 1))


def _transparent(colour: str) -> bool:
    colour = colour.replace(" ", "")
    if colour == "transparent":
        return True
    if re.fullmatch(r"#[0-9a-f]{4}", colour):
        return int(colour[4], 16) == 0
    if re.fullmatch(r"#[0-9a-f]{8}", colour):
        return int(colour[7:9], 16) < 26  # alpha below 0.1
    m = re.fullmatch(r"(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\((.*)\)", colour)
    if not m:
        return False
    args = m.group(1)
    alpha = args.split("/")[1] if "/" in args else (args.split(",")[3] if args.count(",") == 3 else None)
    if alpha is None:
        return False
    n = _number(alpha)
    return n is not None and (n[0] / 100 if n[1] == "%" else n[0]) < 0.1


_KEYWORDS = frozenset({"", "none", "initial", "unset", "inherit", "revert", "revert-layer"})
# scale(0...), scaleX(0), scaleY(0), scale3d(0, ...) or matrix(0, ...): first argument zero.
_ZERO_TRANSFORM = re.compile(r"\b(?:scale|scalex|scaley|scale3d|matrix)\(\s*[+-]?0*(?:\.0*)?\s*[,)\s]")


def transform_state(value: str) -> str:
    """"none", "hide" (scaled to nothing) or "other" (effect not evaluated)."""
    value = value.strip().lower()
    if value in _KEYWORDS:
        return "none"
    return "hide" if _ZERO_TRANSFORM.search(value) else "other"


_FILTER_OPACITY = re.compile(r"\bopacity\(\s*([^)\s]+)\s*\)")


def _hides(d: dict[str, str]) -> bool:
    if d.get("content-visibility") == "hidden":
        return True
    zoom = _fraction(d.get("zoom", "x"))
    if zoom is not None and zoom < 0.1:
        return True
    # The individual transform properties: ``scale: 0`` (or 1 0), ``translate: -100vw``.
    scale = [_fraction(v) for v in d.get("scale", "").split()]
    if any(v is not None and abs(v) < 0.1 for v in scale):
        return True
    if any(_far_negative(v) for v in d.get("translate", "").split()):
        return True
    m = _FILTER_OPACITY.search(d.get("filter", ""))
    if m and (f := _fraction(m.group(1))) is not None and f < 0.1:
        return True
    # A transparent text fill hides the text, unless it shows a background through it ("gradient text").
    clip = d.get("background-clip", "") + d.get("-webkit-background-clip", "")
    if _transparent(d.get("-webkit-text-fill-color", "")) and "text" not in clip:
        return True
    if d.get("display") == "none" or d.get("visibility") in ("hidden", "collapse"):
        return True
    if transform_state(d.get("transform", "")) == "hide":
        return True
    size = _number(d.get("font-size", "x"))
    if size is not None:
        value, unit = size
        limit = {"em": 0.15, "rem": 0.15, "%": 15.0}.get(unit, 2.0)
        if value < limit:
            return True
    opacity = _number(d.get("opacity", "x"))
    if opacity is not None:
        value = opacity[0] / 100 if opacity[1] == "%" else opacity[0]
        if value < 0.1:
            return True
    if d.get("position", "static") != "static" and any(
        _far_negative(d.get(side, "0")) for side in ("left", "top", "right")
    ):
        return True
    margins = d.get("margin", "").split() + [d.get(f"margin-{s}", "0") for s in ("left", "top", "right")]
    if any(_far_negative(m) for m in margins) or _far_negative(d.get("text-indent", "0")):
        return True
    if _transparent(d.get("color", "")):
        return True
    overflow = {d.get(k, "") for k in ("overflow", "overflow-x", "overflow-y")}
    # A box with no room (zero, or at most 1px, wide or tall) that clips its overflow shows nothing.
    if overflow & {"hidden", "clip"} and any(_no_room(d.get(k, "x")) for k in ("height", "max-height", "width", "max-width")):
        return True
    return any(d.get(k, "none") not in ("none", "auto", "initial", "unset", "inherit", "revert")
               for k in ("clip", "clip-path"))


# Properties whose value decides whether text shows, and the effects this parser does not evaluate.
_SIZE_PROPS = ("font-size", "opacity", "height", "max-height", "width", "max-width", "zoom", "scale", "translate",
               "line-height", "text-indent", "letter-spacing", "left", "top", "right", "margin", "margin-left",
               "margin-top", "margin-right", "color", "-webkit-text-fill-color")
_MATH = re.compile(r"\b(?:calc|min|max|clamp|round|mod|rem|abs|sign|sin|cos|tan|exp|pow|sqrt|hypot|log)\(")
_MASK_PROPS = ("mask", "mask-image", "mask-border", "-webkit-mask", "-webkit-mask-image", "-webkit-mask-box-image")
_FILTER_PROPS = ("filter", "-webkit-filter", "backdrop-filter", "-webkit-backdrop-filter")


def uncertain(d: dict[str, str]) -> bool:
    """A declaration block whose effect on its text this parser cannot judge: a size, opacity or colour
    worked out by a CSS function (``font-size: calc(0px)``), a filter (``invert(1)`` turns black text
    white), a mask, or ``contain: size`` with its overflow clipped. Its text "may be hidden": still read,
    and flagged when it holds a value (hides() stays exact; this is the widened check)."""
    if any(_MATH.search(d.get(k, "")) for k in _SIZE_PROPS):
        return True
    if any(d.get(k, "none").strip() not in _KEYWORDS for k in _MASK_PROPS):
        return True
    for k in _FILTER_PROPS:
        value = d.get(k, "none").strip()
        if value not in _KEYWORDS and not _FILTER_OPACITY.fullmatch(value):
            return True
    contain = d.get("contain", "").split()
    overflow = {d.get(k, "") for k in ("overflow", "overflow-x", "overflow-y")}
    return bool({"size", "strict", "inline-size"} & set(contain)) and bool(overflow & {"hidden", "clip"})


# ::first-line and ::first-letter colour or hide part of the element's own text; ::before and ::after
# can draw a box over it.
_TEXT_PSEUDO = re.compile(r"::?(?:first-line|first-letter)\b", re.I)
_BOX_PSEUDO = re.compile(r"::?(?:before|after)\b", re.I)


def _pseudo_may_hide(selector: str, decls: dict[str, str]) -> bool:
    """A pseudo-element rule that may hide or cover its element's text."""
    if _TEXT_PSEUDO.search(selector):
        return any(k in decls for k in ("color", "-webkit-text-fill-color", "opacity", "font-size", "visibility")) \
            or _hides(decls) or uncertain(decls)
    if _BOX_PSEUDO.search(selector):
        # A positioned box with a background is drawn over the text (html_core._covers is the exact check
        # for real elements; here the box's size and stacking are not followed).
        return decls.get("position", "") in ("absolute", "fixed") and any(
            decls.get(k, "none").strip() not in _KEYWORDS for k in ("background", "background-color", "background-image"))
    return False


# ---- custom properties (var()) ----

CustomProps = dict[str, frozenset[str]]  # --name -> every value it is given anywhere on the page
_VAR = re.compile(r"var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*(?:\([^()]*\)[^()]*)*))?\)")
MAX_VAR_EXPANSIONS = 32


def custom_props(css: str, inline: list[str]) -> CustomProps:
    """Every custom property defined in the page's style sheets or style attributes. Where a value
    applies depends on selectors this parser does not follow, so every value is a candidate."""
    found: dict[str, set[str]] = {}
    for block in [*re.findall(r"\{([^{}]*)\}", mask_css(css)[0]), *inline]:
        for name, value in _split_declarations(block):
            if name.startswith("--"):
                found.setdefault(name, set()).add(_IMPORTANT.sub("", value.lower()).strip())
    return {name: frozenset(values) for name, values in found.items()}


def _expansions(style: str, defs: CustomProps) -> list[str] | None:
    """The block with each var() replaced by every value it can take (its definitions, or its fallback
    when it has none, or nothing: an undefined variable makes the declaration invalid, so it is unset).
    None when there are too many combinations or the nesting does not end."""
    out = [style]
    for _ in range(4):
        if not any("var(" in s for s in out):
            return out
        nxt: list[str] = []
        for text in out:
            m = _VAR.search(text)
            if m is None:
                return None  # var( we cannot parse
            values = defs.get(m.group(1)) or frozenset([m.group(2) if m.group(2) is not None else "unset"])
            nxt += [text[:m.start()] + v + text[m.end():] for v in sorted(values)]
            if len(nxt) > MAX_VAR_EXPANSIONS:
                return None
        out = nxt
    return out if not any("var(" in s for s in out) else None


def hide_state(style: str, defs: CustomProps | None = None) -> str:
    """"hide" when the block hides its element, "no" when it does not, "maybe" when it depends on
    which value a CSS variable takes there (or the variables cannot be followed)."""
    if "var(" not in style.lower():
        return "hide" if _hides(_declarations(style)) else "no"
    texts = _expansions(style.lower(), defs or {})
    if texts is None:
        return "maybe"
    results = {_hides(_declarations(t)) for t in texts}
    return "maybe" if len(results) == 2 else ("hide" if True in results else "no")


def hides(style: str, defs: CustomProps | None = None) -> bool:
    """True when a declaration block hides its element (or moves it off-screen)."""
    return hide_state(style, defs) == "hide"


Selector = tuple[str | None, frozenset[str], frozenset[str]]  # tag, classes, ids
# A rule the parser cannot evaluate exactly, widened so it matches every element it could: the last
# compound's tag, classes and ids, plus the attribute names it tests; pseudo-classes, :not() and attribute
# values are dropped. Text in a matched element "may be hidden": it is still read, and flagged only if it holds a value.
Loose = tuple[str | None, frozenset[str], frozenset[str], frozenset[str]]  # tag, classes, ids, attribute names
# A widened rule and, for a colour rule, its colour declarations (None: it hides or moves text outright).
LooseRule = tuple[Loose, "tuple[tuple[str, str], ...] | None"]


def loose_selector(selector: str) -> Loose:
    """``selector`` widened to a ``Loose`` (over-matches: ``.collapse:not(.show)`` -> ``.collapse``,
    ``[hidden]`` -> any element with a hidden attribute, ``:is(a, b)`` -> any element)."""
    s = selector
    while True:  # drop every (...) group, innermost first: :not(), :is(), :nth-child()
        t = re.sub(r"\([^()]*\)", "", s)
        if t == s:
            break
        s = t
    last = re.split(r"(?<!\\)\s*[>+~]\s*|(?<!\\)\s+", s.strip())[-1]
    attrs = frozenset(n.lower() for n in re.findall(r"\[\s*([-\w]+)", last))
    last = re.sub(r"::?[-\w]+", "", re.sub(r"\[[^\]]*\]", "", last))
    c = _COMPOUND.fullmatch(last) if last else None
    if not c:
        return (None, frozenset(), frozenset(), attrs)
    tag = c.group(1).lower() if c.group(1) and c.group(1) != "*" else None
    parts = [(k, _unescape(n)) for k, n in re.findall(rf"([.#])({_NAME})", c.group(2) or "")]
    return (tag, frozenset(n for k, n in parts if k == "."), frozenset(n for k, n in parts if k == "#"), attrs)

# ---- colours (text vs background: the same-colour rule for web pages) ----

# Every CSS named colour (an unknown name used to read as "no colour", see css_named_colours).
_BASIC_COLOURS: dict[str, Rgb] = {
    name: (int(h[0:2], 16) / 255, int(h[2:4], 16) / 255, int(h[4:6], 16) / 255)
    for name, h in CSS_NAMED_COLOURS.items()
}
# -webkit-text-fill-color paints the glyphs instead of color when set (and is inherited), so white
# fill on a white page hides text whatever color says.
TEXT_FILL = "-webkit-text-fill-color"
_COLOUR_PROPS = ("color", "background", "background-color", TEXT_FILL)
# Read per element (html_core), beyond colours: what decides whether a positioned box paints over the
# text around it, blends its own text away, or draws SVG text with no paint at all.
_PAINT_PROPS = frozenset({
    "position", "inset", "top", "right", "bottom", "left", "width", "height", "z-index",
    "background", "background-color", "mix-blend-mode",
    "fill", "fill-opacity", "stroke", "stroke-opacity", "stroke-width",
})
_INHERIT = frozenset({"inherit", "unset", "currentcolor", "revert", "revert-layer"})
_BG_IMAGE = re.compile(r"\b(?:url|image|image-set|element|cross-fade|[a-z-]*gradient)\(")
_DYNAMIC_PSEUDO = re.compile(
    r":(?:hover|focus|focus-within|focus-visible|active|visited|target)\b", re.I
)


def _channel(value: str, scale: float) -> float | None:
    n = _number(value)
    if n is None or n[1] not in ("", "%"):
        return None
    return n[0] / 100 if n[1] == "%" else n[0] / scale


def parse_colour(value: str) -> tuple[Rgb, float] | None:
    """(rgb 0..1, alpha) for hex, rgb()/rgba() and the CSS named colours; else None."""
    v = value.strip().lower()
    if v in _BASIC_COLOURS:
        return _BASIC_COLOURS[v], 1.0
    if v == "transparent":
        return (0.0, 0.0, 0.0), 0.0
    m = re.fullmatch(r"#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})", v)
    if m:
        h = m.group(1)
        if len(h) <= 4:
            h = "".join(c * 2 for c in h)
        nums = [int(h[i:i + 2], 16) / 255 for i in range(0, len(h), 2)]
        return (nums[0], nums[1], nums[2]), (nums[3] if len(nums) == 4 else 1.0)
    m = re.fullmatch(r"rgba?\((.*)\)", v)
    if not m:
        return None
    args = [a for a in re.split(r"[\s,/]+", m.group(1).strip()) if a]
    if len(args) not in (3, 4):
        return None
    rgb = [_channel(a, 255) for a in args[:3]]
    alpha = _channel(args[3], 1) if len(args) == 4 else 1.0
    if any(c is None for c in rgb) or alpha is None:
        return None
    return (rgb[0], rgb[1], rgb[2]), alpha  # type: ignore[return-value]


def _background_colour(value: str) -> tuple[Rgb, float] | None | str:
    """Colour painted by a ``background``/``background-color`` value: (rgb, alpha),
    "none" (shows the parent's background) or None when it cannot be judged
    (an image or gradient, a variable, an unknown colour)."""
    v = value.strip().lower()
    if v in _KEYWORDS or v in _INHERIT or v == "transparent":
        return "none"
    if _BG_IMAGE.search(v) or "var(" in v:
        return None
    colour = parse_colour(v)
    if colour is not None:
        return colour
    # Shorthand: the colour is one of the space-separated parts (outside parentheses).
    found: tuple[Rgb, float] | None = None
    for part in re.findall(r"[a-z-]+\([^)]*\)|\S+", v):
        c = parse_colour(part)
        if c is not None:
            found = c
        elif "(" in part or part.startswith("#"):
            return None
    return found if found is not None else "none"


def _compounds(selector: str) -> list[Selector] | None:
    """Compound selectors joined by descendant/child combinators, outermost first;
    None if anything else is used (sibling combinators, attributes, pseudo-classes)."""
    if re.search(r"(?<!\\)[+~]", selector):
        return None
    out: list[Selector] = []
    for part in re.split(r"(?<!\\)\s*>\s*|(?<!\\)\s+", selector.strip()):
        if not part:
            continue
        c = _COMPOUND.fullmatch(part)
        if not c:
            return None
        tag = c.group(1).lower() if c.group(1) and c.group(1) != "*" else None
        names = [(k, _unescape(n)) for k, n in re.findall(rf"([.#])({_NAME})", c.group(2) or "")]
        out.append((
            tag,
            frozenset(n for k, n in names if k == "."),
            frozenset(n for k, n in names if k == "#"),
        ))
    return out or None


def _specificity(compounds: list[Selector]) -> tuple[int, int, int]:
    return (
        sum(len(ids) for _, _, ids in compounds),
        sum(len(classes) for _, classes, _ in compounds),
        sum(tag is not None for tag, _, _ in compounds),
    )


class ColourRule:
    """``color``/``background`` declarations of one selector in a <style> block."""

    __slots__ = ("compounds", "rank", "decls")

    def __init__(self, compounds: list[Selector], order: int, decls: dict[str, tuple[str, bool]]):
        self.compounds = compounds
        self.rank = (_specificity(compounds), order)
        self.decls = decls


def _declarations_with_importance(text: str) -> dict[str, tuple[str, bool]]:
    out: dict[str, tuple[str, bool]] = {}
    for name, value in _split_declarations(text):
        value = value.lower()
        important = _IMPORTANT.search(value) is not None
        value = _IMPORTANT.sub("", value).strip()
        if name in out and out[name][1] and not important:
            continue
        out[name] = (value, important)
    return out


# Group rules whose inner rules apply only under a condition. The rule parser below reads blocks without
# nesting, so before this an inner rule (".x{color:#000}" inside "@media print{...}") was read as if it
# always applied, and a print-only override made white-on-white text look visible on screen.
_GROUP_RULE = re.compile(r"@(media|supports|container|layer|document|-moz-document)\b([^{};]*)\{", re.IGNORECASE)


def _print_only(query: str) -> bool:
    """A media query list that never matches a screen: every query is for print (or speech)."""
    queries = [q.strip().lower() for q in query.split(",") if q.strip()]
    return bool(queries) and all(
        re.match(r"(?:only\s+)?(?:print|speech)\b", q) or re.fullmatch(r"not\s+(?:screen|all)", q)
        for q in queries
    )


def flatten_group_rules(css: str) -> str:
    """CSS as a screen sees it, one level deep: the blocks of print-only ``@media`` rules are removed;
    other group rules (screen media queries, ``@supports``, ``@layer``, ...) are unwrapped, so their
    rules count as applying (the reader over-applies rather than misses a rule). Expects ``mask_css``
    output (no comments or strings)."""
    out: list[str] = []
    i = 0
    while True:
        m = _GROUP_RULE.search(css, i)
        if m is None:
            out.append(css[i:])
            return "".join(out)
        out.append(css[i:m.start()])
        # Find the group's closing brace.
        depth, j = 1, m.end()
        while j < len(css) and depth:
            depth += {"{": 1, "}": -1}.get(css[j], 0)
            j += 1
        body = css[m.end():j - 1] if depth == 0 else css[m.end():]
        if not (m.group(1).lower() == "media" and _print_only(m.group(2))):
            out.append(flatten_group_rules(body))
        i = j


# Why a page's visibility could not be checked (shown to the user). Fixed wording, never page text.
CSS_MALFORMED = "a style rule could not be read (an unterminated string)"
CSS_IMPORT = "a style sheet loads another one (@import) that was not read"
CSS_ESCAPE = "a style rule is written with escape codes"
# A stop inside @keyframes ("from", "to", "50%"): animation steps, not elements.
_KEYFRAME_STOP = re.compile(r"(?:from|to|[\d.]+%)", re.I)


def _cannot_hide(colours: dict[str, tuple[str, bool]]) -> bool:
    """A colour rule that cannot make text invisible: its text colour is inherited and any background
    is see-through (alpha below 0.5, which the parser ignores anyway)."""
    for name, (value, _) in colours.items():
        v = value.strip().lower()
        if name == "color":
            if v not in _INHERIT and v not in _KEYWORDS:
                return False
        else:
            bg = _background_colour(v)
            if not (bg == "none" or (isinstance(bg, tuple) and bg[1] < 0.5)):
                return False
    return True


def _families(value: str) -> set[str]:
    """Font family names in a font-family (or font) value, lower-cased and unquoted."""
    return {n.strip().strip("'\"").strip().lower() for n in value.split(",") if n.strip()}


def web_font_families(css: str) -> frozenset[str]:
    """Families an ``@font-face`` rule loads from a file (``url(...)``): its glyphs can draw other letters
    than the text holds, or none. A ``local()`` font is one the computer already has. Expects
    ``mask_css`` output."""
    found: set[str] = set()
    for m in re.finditer(r"@font-face\s*\{([^{}]*)\}", css, re.IGNORECASE):
        decls = _declarations(m.group(1))
        if "url(" in decls.get("src", ""):
            found |= _families(decls.get("font-family", ""))
    return frozenset(found)


def uses_web_font(decls: dict[str, str], fonts: frozenset[str]) -> bool:
    """Whether a declaration block sets a font family that is a web font, in ``font-family`` or in the
    ``font`` shorthand (where the family list comes last, after the size)."""
    if not fonts:
        return False
    if _families(decls.get("font-family", "")) & fonts:
        return True
    shorthand = decls.get("font", "").lower()
    # A quoted name is masked to "" (mask_css), so every quoted web font counts as any quoted name.
    return any((name or '""') in shorthand for name in fonts)


def _parse_css(css: str, defs: CustomProps | None = None) -> tuple[list[Selector], list[ColourRule], list[LooseRule], list[ColourRule], list[str]]:
    """Hiding selectors (matched on their last compound only, which over-hides
    rather than under-hides), colour rules, the widened selectors of rules that
    cannot be matched exactly (a hiding or colour rule on an attribute selector,
    pseudo-class or sibling combinator, a transform other than a scale to zero, a
    hiding rule that depends on a CSS variable's value, or a rule that sets a web
    font, whose glyphs can draw other letters or none), paint rules
    (``_PAINT_PROPS``; a selector we cannot match is skipped), and why the whole
    sheet cannot be trusted (empty when it can): an escaped declaration,
    ``@import`` or an unterminated string. Print-only ``@media`` blocks are left
    out (flatten_group_rules)."""
    css, malformed = mask_css(css)
    css = flatten_group_rules(css)
    fonts = web_font_families(css)
    selectors: list[Selector] = []
    colour_rules: list[ColourRule] = []
    paint_rules: list[ColourRule] = []
    reasons: dict[str, None] = {}
    loose: dict[LooseRule, None] = {}
    if malformed:
        reasons[CSS_MALFORMED] = None
    if "@import" in css.lower():
        reasons[CSS_IMPORT] = None
    for order, m in enumerate(re.finditer(r"([^{}]*)\{([^{}]*)\}", css)):
        if has_escape(m.group(2)):
            reasons[CSS_ESCAPE] = None
        decls = _declarations_with_importance(m.group(2))
        rule_sels = [sel for sel in (raw.strip() for raw in m.group(1).split(","))
                     if sel and not sel.startswith("@") and not _PSEUDO_ELEMENT.search(sel)
                     and not _KEYFRAME_STOP.fullmatch(sel)]
        plain_decls = {k: v for k, (v, _) in decls.items()}
        if uses_web_font(plain_decls, fonts) or uncertain(plain_decls):
            for sel in rule_sels:
                loose[(loose_selector(sel), None)] = None
        # A pseudo-element that may hide or cover its element's text: the element's text may be hidden.
        for raw in m.group(1).split(","):
            sel = raw.strip()
            if sel and not sel.startswith("@") and _PSEUDO_ELEMENT.search(sel) and _pseudo_may_hide(sel, plain_decls):
                loose[(loose_selector(sel), None)] = None
        paint = {k: v for k, v in decls.items() if k in _PAINT_PROPS}
        if paint:
            for raw in m.group(1).split(","):
                sel = raw.strip()
                if not sel or sel.startswith("@") or _PSEUDO_ELEMENT.search(sel) or _DYNAMIC_PSEUDO.search(sel):
                    continue
                compounds = _compounds(sel)
                if compounds is not None:
                    paint_rules.append(ColourRule(compounds, order, paint))
        colours = {k: v for k, v in decls.items() if k in _COLOUR_PROPS}
        if colours:
            for raw in m.group(1).split(","):
                sel = raw.strip()
                if not sel or sel.startswith("@") or _PSEUDO_ELEMENT.search(sel) or _DYNAMIC_PSEUDO.search(sel) \
                        or _KEYFRAME_STOP.fullmatch(sel):
                    continue  # generated content, interaction states or animation steps only
                compounds = _compounds(sel)
                if compounds is None:
                    if not _cannot_hide(colours):
                        loose[(loose_selector(sel), tuple(sorted((k, v) for k, (v, _) in colours.items())))] = None
                else:
                    colour_rules.append(ColourRule(compounds, order, colours))
        state = hide_state(m.group(2), defs)
        if state != "hide":
            # Hides depending on a variable's value, or moves text by a transform we cannot judge.
            if state == "maybe" or transform_state(decls.get("transform", ("", False))[0]) == "other":
                for sel in rule_sels:
                    loose[(loose_selector(sel), None)] = None
            continue
        for raw in m.group(1).split(","):
            sel = raw.strip()
            if not sel or sel.startswith("@") or _PSEUDO_ELEMENT.search(sel) or _KEYFRAME_STOP.fullmatch(sel):
                continue
            last = re.split(r"(?<!\\)\s*[>+~]\s*|(?<!\\)\s+", sel)[-1]
            c = _COMPOUND.fullmatch(last)
            if not c or not last:
                loose[(loose_selector(sel), None)] = None  # attribute selector, pseudo-class, ...
                continue
            tag = c.group(1).lower() if c.group(1) and c.group(1) != "*" else None
            parts = [(k, _unescape(n)) for k, n in re.findall(rf"([.#])({_NAME})", c.group(2) or "")]
            selectors.append((
                tag,
                frozenset(n for k, n in parts if k == "."),
                frozenset(n for k, n in parts if k == "#"),
            ))
    return selectors, colour_rules, list(loose), paint_rules, list(reasons)


def _attrs(attrs: list[tuple[str, str | None]]) -> dict[str, str]:
    """Attribute names lower-cased; the FIRST occurrence wins, as in browsers."""
    out: dict[str, str] = {}
    for k, v in attrs:
        out.setdefault(k.lower(), v or "")
    return out


EMBED_REASON = "the page embeds framed content (iframe, object or embed), which the reader does not read"
MAX_STYLESHEETS = 20


def stylesheet_href(href: str, base_url: str | None) -> str:
    """A <link rel=stylesheet> href as an absolute URL (the key the host's downloaded sheets use)."""
    href = href.strip()
    return urljoin(base_url, href) if base_url else href


class _Prepass(HTMLParser):
    """Collect every <style> block and every given external style sheet, in page order (rules apply
    wherever they appear), and the style sheets that were not given. Scripts are never run, so
    they change nothing the reader reads."""

    def __init__(self, base_url: str | None = None, sheets: dict[str, str] | None = None) -> None:
        super().__init__(convert_charrefs=True)
        self.css: list[str] = []
        self.inline: list[str] = []  # style attributes, for the custom properties they define
        self.reasons: dict[str, None] = {}
        self.stylesheets: list[tuple[str, bool]] = []  # (absolute href, read)
        self._base_url = base_url
        self._sheets = sheets or {}
        self._in_style = False
        self._inert = 0  # depth inside <template>/<noscript>: their <style> never applies on a page with scripts

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a = _attrs(attrs)
        if tag == "link" and "stylesheet" in a.get("rel", "").lower().split() and a.get("href", "").strip():
            href = stylesheet_href(a["href"], self._base_url)
            text = self._sheets.get(href)
            if text is not None:
                self.css.append(text)
            if len(self.stylesheets) < MAX_STYLESHEETS:
                self.stylesheets.append((href, text is not None))
        elif tag in _UNVERIFIABLE_EMBEDS:  # framed content (incl. iframe srcdoc) is not read
            self.reasons[EMBED_REASON] = None
        style = a.get("style", "")
        if "--" in style:
            self.inline.append(style)
        if tag in ("template", "noscript"):
            self._inert += 1
        media = a.get("media", "")
        self._in_style = tag == "style" and not self._inert and not (media and _print_only(media))

    def handle_endtag(self, tag: str) -> None:
        if tag == "style":
            self._in_style = False
        elif tag in ("template", "noscript") and self._inert:
            self._inert -= 1

    def handle_data(self, data: str) -> None:
        if self._in_style:
            self.css.append(data)
