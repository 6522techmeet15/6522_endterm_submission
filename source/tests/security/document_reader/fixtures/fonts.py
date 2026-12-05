"""Test-only synthetic TrueType fonts built with fontTools (box outlines only)."""

from __future__ import annotations

import io
import logging

from fontTools.agl import UV2AGL, toUnicode
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

# fontTools logs warnings about the minimal synthetic tables; keep test output clean.
logging.getLogger("fontTools").setLevel(logging.ERROR)


def glyph_names_for(text: str) -> list[str]:
    """AGL glyph names for the distinct characters of ``text`` (in first-seen order)."""
    return list(dict.fromkeys(UV2AGL[ord(c)] for c in text))


def _box() -> object:
    pen = TTGlyphPen(None)
    pen.moveTo((50, 0))
    pen.lineTo((50, 700))
    pen.lineTo((550, 700))
    pen.lineTo((550, 0))
    pen.closePath()
    return pen.glyph()


def build_ttf(
    glyph_names: list[str],
    *,
    cmap: dict[int, str] | None = None,
    keep_names: bool = True,
    ps_name: str = "SynthFont",
    symbol_cmap: dict[int, str] | None = None,
) -> bytes:
    """A TrueType program whose glyphs (after ``.notdef``) are ``glyph_names``, in order.

    The cmap maps each name's AGL Unicode to it; ``cmap`` (Unicode -> glyph name)
    entries override that.
    ``keep_names=False`` writes a format 3 ``post`` table (no glyph names).
    ``symbol_cmap`` (code -> glyph name) adds a (3,0) symbol subtable.
    """
    order = [".notdef", *glyph_names]
    full_cmap: dict[int, str] = {}
    for name in glyph_names:
        text = toUnicode(name)
        if len(text) == 1:
            full_cmap[ord(text)] = name
    full_cmap.update(cmap or {})
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(order)
    fb.setupCharacterMap(full_cmap)
    fb.setupGlyf({name: _box() for name in order})
    fb.setupHorizontalMetrics({name: (600, 50) for name in order})
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable(
        {"familyName": "Synth", "styleName": "Regular", "psName": ps_name}
    )
    fb.setupOS2()
    fb.setupPost(keepGlyphNames=keep_names)
    if symbol_cmap:
        from fontTools.ttLib.tables._c_m_a_p import CmapSubtable

        sub = CmapSubtable.newSubtable(4)
        sub.platformID, sub.platEncID, sub.language = 3, 0, 0
        sub.cmap = dict(symbol_cmap)
        fb.font["cmap"].tables.append(sub)
    out = io.BytesIO()
    fb.save(out)
    return out.getvalue()


def build_cff(glyph_names: list[str]) -> bytes:
    """A bare CFF (``/FontFile3 /Type1C``-style) program with ``glyph_names``."""
    from fontTools.pens.t2CharStringPen import T2CharStringPen

    order = [".notdef", *glyph_names]
    charstrings = {}
    for name in order:
        pen = T2CharStringPen(600, None)
        pen.moveTo((50, 0))
        pen.lineTo((50, 700))
        pen.lineTo((550, 700))
        pen.closePath()
        charstrings[name] = pen.getCharString()
    fb = FontBuilder(1000, isTTF=False)
    fb.setupGlyphOrder(order)
    fb.setupCharacterMap({})
    fb.setupCFF("SynthCFF", {"FullName": "SynthCFF"}, charstrings, {})
    return fb.font.getTableData("CFF ")
