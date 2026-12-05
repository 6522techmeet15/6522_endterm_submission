"""HTML hidden-content parser: the part of the web probe that reads attacker-controlled bytes.

Standard library plus ``reader.textutil``, ``reader.colour`` and its CSS half
(``reader.web.html_css``) only (no pydantic, httpx, pypdfium2), so it can run inside the WebAssembly
sandbox. It only *parses*: it returns plain
lists of visible text, hidden text (with where it was hidden) and links, in page order.
The host decides what is risky, caps the lists and builds the verdict
(``reader.web.probe.result_from_core``), so a parser taken over by a crafted page can at
worst misreport what is visible.

Run as a script, it reads ``{"html": str, "base_url": str | null}`` as JSON on stdin and
writes the result as JSON on stdout.
"""

from __future__ import annotations

import json
import re
import sys
from html.parser import HTMLParser
from urllib.parse import urljoin

from reader.colour import SAME_COLOUR_DELTA_E, Rgb, delta_e
from reader.textutil import norm_ws, scheme_of
from reader.web.html_css import (  # the CSS half of the parser, moved there whole
    ColourRule,
    CustomProps,
    Loose,
    LooseRule,
    Selector,
    _BLOCK,
    _COLOUR_PROPS,
    TEXT_FILL,
    _HIDDEN_ATTRS,
    _INHERIT,
    _KEYWORDS,
    _PAINT_PROPS,
    _Prepass,
    _TECHNICAL_META,
    _VOID,
    _attrs,
    _background_colour,
    _declarations,
    _declarations_with_importance,
    _fraction,
    _number,
    _parse_css,
    _far_negative,
    _transparent,
    _zero,
    custom_props,
    has_escape,
    hide_state,
    hides,
    mask_css,
    parse_colour,
    transform_state,
    uncertain,
    uses_web_font,
    web_font_families,
)

MAX_ANCHOR_CHARS = 500
# Hard cap on hidden items and links returned. The host keeps far fewer
# (MAX_TEXT_ITEMS); past this the result is marked overflow and treated as unverifiable.
MAX_RAW_ITEMS = 50_000
# Visible text that a rule the parser cannot evaluate exactly may hide; the host looks for values in it.
MAX_UNCHECKED_CHARS = 100_000
# Why the page's visibility cannot be checked (shown to the user). Fixed wording, never page text.
COVER_REASON = "a box with a solid background is drawn over part of the page and may cover text"


# ---- HTML probe -------------------------------------------------------------


_WHITE: Rgb = (1.0, 1.0, 1.0)
_BLACK: Rgb = (0.0, 0.0, 0.0)
_INLINE_RANK = ((1, 0, 0, 0), 0)  # an inline style beats any selector of equal importance
# Content a browser never draws: <canvas>, <noembed>, <video> and <audio> fallbacks, a <datalist>'s
# options, <rp> (shown only where ruby is not supported) and MathML annotations. (A closed <dialog> and a
# popover too: see _own_hidden.)
_NEVER_DRAWN = frozenset({"noscript", "template", "textarea", "noembed", "noframes", "datalist", "canvas",
                          "video", "audio", "rp", "annotation", "annotation-xml"})
# SVG elements whose text is a tooltip or is only drawn where something else uses it.
_SVG_UNDRAWN = frozenset({"title", "desc", "metadata", "defs", "symbol", "clippath", "mask", "pattern", "marker"})
_SVG_TEXT = frozenset({"text", "tspan", "textpath"})
# SVG presentation attributes: style that applies with less weight than any CSS rule.
_SVG_PRESENTATION = ("display", "visibility", "opacity", "font-size", "transform", "fill", "fill-opacity",
                     "stroke", "stroke-opacity", "stroke-width")
_SVG_PAINT_DEFAULT = {"fill": "black", "fill-opacity": "1", "stroke": "none", "stroke-opacity": "1", "stroke-width": "1"}
_NORMAL_BLEND = frozenset({"normal", "initial", "unset", "inherit", "revert", "revert-layer"})


class _RuleIndex:
    """Rules by the key of their last compound (an id, else a class, else the tag), so an element
    is only matched against rules that can apply to it."""

    def __init__(self, rules: list[ColourRule]) -> None:
        self.by_key: dict[tuple[str, str], list[ColourRule]] = {}
        for rule in rules:
            tag, classes, ids = rule.compounds[-1]
            key = ("#", min(ids)) if ids else (".", min(classes)) if classes else ("t", tag or "*")
            self.by_key.setdefault(key, []).append(rule)

    def candidates(self, sel: Selector) -> list[ColourRule]:
        tag, classes, ids = sel
        keys = [("t", "*"), ("t", tag), *((".", c) for c in classes), *(("#", i) for i in ids)]
        return [rule for key in keys for rule in self.by_key.get(key, ())]


def _edge(value: str | None) -> bool:
    """An offset of zero or less: the box reaches that side of its container."""
    n = _number(value or "x")
    return n is not None and n[0] <= 0


def _full(value: str | None) -> bool:
    n = _number(value or "x")
    return n is not None and n[1] in ("%", "vw", "vh", "dvw", "dvh", "svw", "svh", "lvw", "lvh") and n[0] >= 100


def _opaque(value: str) -> bool:
    """A background that hides what is under it: a solid colour, or a gradient of solid colours."""
    colour = _background_colour(value)
    if isinstance(colour, tuple):
        return colour[1] >= 0.9
    if colour is None and "gradient(" in value and "url(" not in value and "var(" not in value:
        stops = [c for c in (parse_colour(t) for t in re.findall(r"#[0-9a-f]{3,8}|rgba?\([^)]*\)|[a-z]+", value)) if c]
        return bool(stops) and all(alpha >= 0.9 for _, alpha in stops)
    return False


def _covers(values: dict[str, str]) -> bool:
    """A positioned box stretched over its whole container with an opaque background: it paints over
    the text there (positioned boxes are drawn above ordinary ones), unless it sits below them."""
    if values.get("position") not in ("absolute", "fixed"):
        return False
    z = _number(values.get("z-index", "x"))
    if z is not None and z[0] < 0:
        return False
    inset = values.get("inset", "").split()
    sides = dict(zip(("top", "right", "bottom", "left"), (inset * 4)[:4] if len(inset) in (1, 2, 4)
                     else (inset + inset[1:2])[:4] if len(inset) == 3 else [None] * 4))
    side = {k: values.get(k, sides.get(k)) for k in ("top", "right", "bottom", "left")}
    across = (_edge(side["left"]) and _edge(side["right"])) or (
        _full(values.get("width")) and (_edge(side["left"]) or _edge(side["right"])))
    down = (_edge(side["top"]) and _edge(side["bottom"])) or (
        _full(values.get("height")) and (_edge(side["top"]) or _edge(side["bottom"])))
    background = values.get("background-color") or values.get("background") or ""
    return across and down and _opaque(background)


def _paints(colour: str, opacity: str) -> bool:
    if colour in ("none", "transparent") or _transparent(colour):
        return False
    f = _fraction(opacity)
    return f is None or f >= 0.1


class _Element:
    __slots__ = ("tag", "hidden", "root", "discard", "sel", "colour", "bg", "same", "closed_details",
                 "svg_paint", "fill", "maybe")

    def __init__(self, tag: str, hidden: bool, root: bool, discard: bool, sel: Selector,
                 colour: Rgb | None, bg: Rgb | None, closed_details: bool,
                 svg_paint: dict[str, str] | None = None, fill: Rgb | None | bool = False,
                 maybe: bool = False) -> None:
        self.tag, self.hidden, self.root, self.discard = tag, hidden, root, discard
        self.maybe = maybe  # a rule the parser cannot evaluate exactly may hide it
        self.sel = sel
        # Resolved text colour and background (None: cannot be judged).
        self.colour, self.bg = colour, bg
        # Inherited -webkit-text-fill-color: False when none is set (the glyphs are drawn in colour),
        # None when it cannot be judged. The glyphs are drawn in it whatever colour a child sets.
        self.fill = fill
        painted = colour if fill is False else fill
        self.same = painted is not None and bg is not None and delta_e(painted, bg) < SAME_COLOUR_DELTA_E
        self.closed_details = closed_details
        self.svg_paint = svg_paint  # inside <svg>: the inherited fill and stroke
        self.maybe = maybe  # a rule the parser cannot evaluate exactly may hide it


def _legacy_colour(value: str) -> str:
    """An HTML colour attribute as CSS: browsers also accept hex without "#" ("ffffff")."""
    v = value.strip().lower()
    return f"#{v}" if re.fullmatch(r"[0-9a-f]{3}|[0-9a-f]{6}", v) else v


def _compound_matches(compound: Selector, sel: Selector) -> bool:
    c_tag, c_classes, c_ids = compound
    tag, classes, ids = sel
    return (c_tag is None or c_tag == tag) and c_classes <= classes and c_ids <= ids


def _loose_matches(loose: Loose, sel: Selector, attrs: dict[str, str]) -> bool:
    l_tag, l_classes, l_ids, l_attrs = loose
    return _compound_matches((l_tag, l_classes, l_ids), sel) and all(n in attrs for n in l_attrs)


def _blends(colours: dict[str, str], colour: Rgb | None, bg: Rgb | None) -> bool:
    """Whether a colour rule, if it applied, could leave text near its background (or cannot be judged)."""
    if "color" in colours:
        v = colours["color"].strip().lower()
        if v not in _INHERIT and v not in _KEYWORDS:
            parsed = parse_colour(v)
            if parsed is None:
                return True
            colour = parsed[0] if parsed[1] >= 0.1 else bg  # near-transparent text: invisible
    for name in ("background", "background-color"):
        if name in colours:
            parsed_bg = _background_colour(colours[name])
            if parsed_bg is None:
                return True
            if parsed_bg != "none" and parsed_bg[1] >= 0.5:  # type: ignore[index]
                bg = parsed_bg[0]  # type: ignore[index]
    return colour is None or bg is None or delta_e(colour, bg) < SAME_COLOUR_DELTA_E


class _Page(HTMLParser):
    def __init__(self, selectors: list[Selector], colour_rules: list[ColourRule],
                 base_url: str | None, loose: list[LooseRule] | None = None,
                 paint_rules: list[ColourRule] | None = None, defs: CustomProps | None = None,
                 fonts: frozenset[str] = frozenset()) -> None:
        super().__init__(convert_charrefs=True)
        self.selectors = selectors
        self.colour_rules = colour_rules
        self.loose = loose or []
        self.paint_rules = _RuleIndex(paint_rules or [])
        self.defs = defs or {}
        self.fonts = fonts  # web font families (html_css.web_font_families)
        self.reasons: dict[str, None] = {}  # why the whole page's visibility cannot be trusted
        self.unchecked: list[str] = []  # visible text in "maybe hidden" elements
        self._unchecked_len = 0
        self._maybe_here = False  # the element being opened may be hidden (an inline var() or SVG paint)
        self.base_url = base_url
        self.stack: list[_Element] = []
        self.visible: list[str] = []
        self.hidden: list[tuple[str, str]] = []  # (text, source), in page order
        self.links: list[tuple[str, str | None]] = []  # (url, anchor text)
        self.overflow = False  # more than MAX_RAW_ITEMS of either
        self._buffer: list[str] | None = None  # text of the open hidden subtree
        self._buffer_source = "element"  # "json_ld" for a JSON-LD script
        self._loose: list[str] = []  # hidden text nodes outside a hidden subtree
        self._anchors: list[tuple[str, int]] = []  # (url, index into visible)
        self.scripts = 0  # <script> elements, JSON-LD not counted (#305)
        self.noscript_js = False  # a <noscript> says the page needs JavaScript
        self._noscript = 0  # open <noscript> elements

    # -- helpers
    def _keep(self, items: list, item: tuple) -> None:
        if len(items) < MAX_RAW_ITEMS:
            items.append(item)
        else:
            self.overflow = True

    def _add_hidden(self, text: str, source: str) -> None:
        text = norm_ws(text)
        if text:
            self._keep(self.hidden, (text, source))

    def _flush(self) -> None:
        if self._buffer is not None:
            self._add_hidden("".join(self._buffer), self._buffer_source)
            self._buffer = None

    def _flush_loose(self) -> None:
        if self._loose:
            self._add_hidden("".join(self._loose), "element")
            self._loose = []

    def _add_link(self, href: str, anchor: str | None) -> None:
        href = href.strip()
        if not href or href.startswith("#"):
            return
        if self.base_url and not scheme_of(href):
            href = urljoin(self.base_url, href)
        self._keep(self.links, (href, anchor or None))

    def _matches(self, tag: str, attrs: dict[str, str]) -> bool:
        classes = set(attrs.get("class", "").split())
        ids = {attrs["id"]} if attrs.get("id") else set()
        return any(
            (s_tag is None or s_tag == tag) and s_classes <= classes and s_ids <= ids
            for s_tag, s_classes, s_ids in self.selectors
        )

    def _own_hidden(self, tag: str, attrs: dict[str, str], svg: dict[str, str] | None) -> bool:
        parent = self.stack[-1] if self.stack else None
        style = _declarations(attrs.get("style", ""))
        inline = hide_state(attrs.get("style", ""), self.defs)
        if inline == "maybe":
            self._maybe_here = True  # hides or not depending on which value a CSS variable takes
        in_svg = parent is not None and parent.svg_paint is not None
        return (
            tag in _NEVER_DRAWN
            or (tag == "dialog" and "open" not in attrs)
            # A popover shows only once a script or a button opens it.
            or "popover" in attrs
            # SVG text placed far outside the drawing ("x=-9999").
            or (in_svg and tag in _SVG_TEXT and any(_far_negative(attrs.get(k, "0")) for k in ("x", "y", "dx", "dy")))
            or (in_svg and tag in _SVG_UNDRAWN)
            or (in_svg and hides("; ".join(f"{k}: {attrs[k]}" for k in _SVG_PRESENTATION if k in attrs)))
            or (svg is not None and tag in _SVG_TEXT and not self._svg_text_paints(svg))
            or (tag == "script" and attrs.get("type", "").strip().lower() == "application/ld+json")
            or "hidden" in attrs
            or attrs.get("aria-hidden", "").strip().lower() == "true"
            or inline == "hide"
            or self._matches(tag, attrs)
            # A zero-size <svg> draws nothing (its overflow is hidden by default).
            or (tag == "svg" and any(_zero(attrs.get(k, "x")) or _zero(style.get(k, "x"))
                                     for k in ("width", "height")))
            # Only <summary> shows while <details> is closed.
            or (parent is not None and parent.closed_details and tag != "summary")
        )

    def _svg_text_paints(self, paint: dict[str, str]) -> bool:
        """SVG text draws only with a fill or a stroke; one set by a CSS variable cannot be judged."""
        if any("var(" in v for v in paint.values()):
            self._maybe_here = True
            return True
        width = _number(paint["stroke-width"])
        return _paints(paint["fill"], paint["fill-opacity"]) or (
            _paints(paint["stroke"], paint["stroke-opacity"]) and (width is None or width[0] > 0))

    def _cascade(self, sel: Selector, inline: str, rules: list[ColourRule] | None = None,
                 props: tuple[str, ...] | frozenset[str] = _COLOUR_PROPS) -> dict[str, str]:
        """Winning ``color``/``background``/``background-color`` values for an element (or ``props``
        from ``rules``): !important first, then specificity, then source order; inline style last."""
        ancestors = [el.sel for el in reversed(self.stack)]
        best: dict[str, tuple[tuple, str]] = {}

        def offer(name: str, value: str, important: bool, rank: tuple) -> None:
            key = (important, rank)
            if name not in best or key >= best[name][0]:
                best[name] = (key, value)

        for rule in self.colour_rules if rules is None else rules:
            *outer, last = rule.compounds
            if not _compound_matches(last, sel):
                continue
            i = 0
            for anc in ancestors:  # nearest first: match the remaining compounds inside-out
                if i < len(outer) and _compound_matches(outer[-1 - i], anc):
                    i += 1
            if i < len(outer):
                continue
            for name, (value, important) in rule.decls.items():
                offer(name, value, important, rule.rank)
        for name, (value, important) in _declarations_with_importance(inline).items():
            if name in props:
                offer(name, value, important, _INLINE_RANK)
        out = {name: value for name, (_, value) in best.items()}
        # Of background / background-color, the later-ranked declaration wins.
        if "background" in best and "background-color" in best:
            drop = "background" if best["background-color"][0] >= best["background"][0] else "background-color"
            del out[drop]
        return out

    def _maybe(self, sel: Selector, attrs: dict[str, str], colour: Rgb | None, bg: Rgb | None) -> bool:
        """Whether a rule the parser cannot evaluate exactly may hide this element: a hiding or
        moving rule that may match it, or a colour rule that would leave its text near its background."""
        style = attrs.get("style", "")
        if has_escape(style) or mask_css(style)[1]:
            return True
        if not hides(style) and transform_state(_declarations(style).get("transform", "")) == "other":
            return True
        if uses_web_font(_declarations(style), self.fonts):
            return True  # its glyphs can draw other letters than the text holds, or none
        if uncertain(_declarations(style)):
            return True  # calc(), a filter, a mask or contain: size (html_css.uncertain)
        # A <select> shows one option; an SVG <switch> draws only its first child that matches the reader's
        # language and features. Which one is not followed here.
        if sel[0] == "option" or (sel[0] == "switch" and self.stack and self.stack[-1].svg_paint is not None):
            return True
        for rule, colours in self.loose:
            if _loose_matches(rule, sel, attrs) and (colours is None or _blends(dict(colours), colour, bg)):
                return True
        return False

    def _colours(self, sel: Selector, inline: str, attrs: dict[str, str] | None = None
                 ) -> tuple[Rgb | None, Rgb | None, Rgb | None | bool, bool]:
        """(text colour, background, text fill colour) of an element, inherited where not set, and
        whether a colour could not be read (the element may be hidden)."""
        unknown = False
        parent = self.stack[-1] if self.stack else None
        colour = parent.colour if parent else _BLACK
        bg = parent.bg if parent else _WHITE
        fill: Rgb | None | bool = parent.fill if parent else False
        values = self._cascade(sel, inline)
        # Presentational attributes (<font color>, <body text>, bgcolor) are the lowest-priority
        # author style: any CSS rule wins over them.
        a = attrs or {}
        tag = sel[0]
        legacy_colour = a.get("color") if tag == "font" else a.get("text") if tag == "body" else None
        if legacy_colour and "color" not in values:
            values["color"] = _legacy_colour(legacy_colour)
        if a.get("bgcolor") and "background" not in values and "background-color" not in values:
            values["background-color"] = _legacy_colour(a["bgcolor"])
        if TEXT_FILL in values:
            v = values[TEXT_FILL].strip().lower()
            if v == "currentcolor" or v in _KEYWORDS:
                fill = False
            elif v not in _INHERIT:
                parsed_fill = parse_colour(v)
                if parsed_fill is None:
                    unknown = True
                    fill = None
                elif parsed_fill[1] >= 0.1:  # a transparent fill is caught by hides()
                    fill = parsed_fill[0]
        if "color" in values:
            v = values["color"]
            if v == "initial":
                colour = _BLACK
            elif v not in _INHERIT and v not in _KEYWORDS:
                parsed = parse_colour(v)
                if parsed is None:
                    unknown = True
                    colour = None
                elif parsed[1] >= 0.1:  # a near-transparent colour is caught by hides()
                    colour = parsed[0]
        for name in ("background", "background-color"):
            if name in values:
                parsed_bg = _background_colour(values[name])
                if parsed_bg is None:
                    unknown = True
                    bg = None
                elif parsed_bg != "none" and parsed_bg[1] >= 0.5:  # type: ignore[index]
                    bg = parsed_bg[0]  # type: ignore[index]
        return colour, bg, fill, unknown

    def _close_anchor(self) -> None:
        href, start = self._anchors.pop()
        self._add_link(href, norm_ws("".join(self.visible[start:]))[:MAX_ANCHOR_CHARS])

    # -- parser callbacks
    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a = _attrs(attrs)
        self._note_javascript(tag, a)
        parent_hidden = bool(self.stack) and self.stack[-1].hidden
        for name in _HIDDEN_ATTRS:
            if a.get(name):
                self._add_hidden(a[name], "attribute")
        if tag == "meta" and a.get("content") and "http-equiv" not in a:
            if a.get("name", "").strip().lower() not in _TECHNICAL_META:
                self._add_hidden(a["content"], "meta")
        if tag == "input" and a.get("type", "").lower() == "hidden" and a.get("value"):
            self._add_hidden(a["value"], "attribute")
        if tag == "area" and a.get("href"):
            self._add_link(a["href"], None)
        if tag in _VOID:
            if tag in _BLOCK and not parent_hidden:
                self.visible.append("\n")
            return
        sel: Selector = (
            tag,
            frozenset(a.get("class", "").split()),
            frozenset([a["id"]] if a.get("id") else []),
        )
        parent = self.stack[-1] if self.stack else None
        paint = self._cascade(sel, a.get("style", ""), self.paint_rules.candidates(sel), _PAINT_PROPS) if not parent_hidden else {}
        svg = None
        if tag == "svg" or (parent is not None and parent.svg_paint is not None):
            svg = dict(parent.svg_paint) if parent is not None and parent.svg_paint is not None else dict(_SVG_PAINT_DEFAULT)
            for name in svg:  # presentation attribute, then CSS
                value = paint.get(name, a.get(name, "").strip().lower())
                if value and value not in _INHERIT:
                    svg[name] = value
        hidden = parent_hidden or self._own_hidden(tag, a, svg)
        is_ld = tag == "script" and a.get("type", "").strip().lower() == "application/ld+json"
        discard = tag in ("script", "style") and not is_ld
        root = hidden and not parent_hidden
        if root:
            self._buffer = []
            # An SVG <title> or <desc> is a tooltip: judged like a title attribute.
            label = tag in ("title", "desc") and parent is not None and parent.svg_paint is not None
            self._buffer_source = "json_ld" if is_ld else "attribute" if label else "element"
        if not hidden and _covers(paint):
            self.reasons[COVER_REASON] = None  # it may cover text a reader of the page cannot see
        # Under a mix-blend-mode, how text looks depends on what is behind it: it may vanish into it.
        blend = paint.get("mix-blend-mode", "normal") not in _NORMAL_BLEND
        colour, bg, fill, unknown = self._colours(sel, a.get("style", ""), a) if not hidden else (None, None, False, False)
        closed = tag == "details" and "open" not in a
        maybe = not hidden and ((bool(self.stack) and self.stack[-1].maybe) or unknown or blend
                                or self._maybe_here or self._maybe(sel, a, colour, bg))
        self._maybe_here = False
        self.stack.append(_Element(tag, hidden, root, discard, sel, colour, bg, closed, svg, fill, maybe))
        if tag == "a" and a.get("href"):
            self._anchors.append((a["href"], len(self.visible)))
        if tag in _BLOCK and not hidden:
            self.visible.append("\n")

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)
        if tag not in _VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag: str) -> None:
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i].tag == tag:
                break
        else:
            return  # stray end tag
        while len(self.stack) > i:
            el = self.stack.pop()
            if el.tag == "noscript" and self._noscript:
                self._noscript -= 1
            if el.tag == "a" and self._anchors:
                self._close_anchor()
            if el.root:
                self._flush()
            if el.tag in _BLOCK and not el.hidden:
                self._flush_loose()
                self.visible.append("\n")

    def handle_data(self, data: str) -> None:
        if self._noscript and not self.noscript_js and "javascript" in data.lower():
            self.noscript_js = True
        top = self.stack[-1] if self.stack else None
        if top is not None and top.discard:
            return
        if top is not None and top.hidden:
            if self._buffer is not None:
                self._buffer.append(data)
            return
        # Text coloured like its background, or loose text in a closed <details>.
        if top is not None and (top.same or top.closed_details):
            self._loose.append(data)
            return
        if data.strip():
            self._flush_loose()
            if top is not None and top.maybe and self._unchecked_len < MAX_UNCHECKED_CHARS:
                self.unchecked.append(data)
                self._unchecked_len += len(data)
        self.visible.append(re.sub(r"\s+", " ", data))

    def _note_javascript(self, tag: str, attrs: dict[str, str]) -> None:
        """Counts what says a page builds its text with JavaScript (#305): scripts, and <noscript>."""
        if tag == "script" and attrs.get("type", "").strip().lower() != "application/ld+json":
            self.scripts = min(self.scripts + 1, MAX_RAW_ITEMS)
        elif tag == "noscript":
            self._noscript += 1

    def handle_comment(self, data: str) -> None:
        self._add_hidden(data, "comment")

    def finish(self) -> None:
        self.close()
        while self._anchors:
            self._close_anchor()
        self._flush()
        self._flush_loose()


def parse_html(html: str, base_url: str | None = None, sheets: dict[str, str] | None = None) -> dict:
    """Plain-data result: ``visible`` (text), ``hidden`` ([text, source] pairs), ``links``
    ([url, anchor] pairs), ``unverifiable`` and ``overflow`` flags, ``reasons`` (why the whole page's
    visibility cannot be trusted; ``unverifiable`` is true when there are any), ``unchecked`` (visible
    text a rule the parser cannot evaluate exactly may hide), ``stylesheets`` ([href, read] pairs), and
    ``scripts`` (how many <script> elements, JSON-LD not counted) and ``noscript_js`` (a <noscript> says
    the page needs JavaScript), from which the host decides whether a browser must open it (#305).

    ``sheets``: external style sheets the host downloaded, by absolute href; the rest are not read."""
    pre = _Prepass(base_url, sheets)
    pre.feed(html)
    pre.close()
    css = "\n".join(pre.css)
    defs = custom_props(css, pre.inline)
    selectors, colour_rules, loose, paint_rules, css_reasons = _parse_css(css, defs)
    page = _Page(selectors, colour_rules, base_url, loose, paint_rules, defs, web_font_families(mask_css(css)[0]))
    page.feed(html)
    page.finish()

    lines = (norm_ws(line) for line in "".join(page.visible).split("\n"))
    reasons = list(dict.fromkeys([*pre.reasons, *css_reasons, *page.reasons]))
    return {
        "visible": "\n".join(line for line in lines if line),
        "hidden": [list(item) for item in page.hidden],
        "links": [list(item) for item in page.links],
        "unverifiable": bool(reasons),
        "overflow": page.overflow,
        "reasons": reasons,
        "unchecked": norm_ws(" ".join(page.unchecked))[:MAX_UNCHECKED_CHARS],
        "stylesheets": [[href, read] for href, read in pre.stylesheets],
        "scripts": page.scripts,
        "noscript_js": page.noscript_js,
    }


def main() -> None:
    job = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    out = parse_html(job["html"], job.get("base_url"), job.get("sheets"))
    sys.stdout.write(json.dumps(out, ensure_ascii=True))


if __name__ == "__main__":
    main()
