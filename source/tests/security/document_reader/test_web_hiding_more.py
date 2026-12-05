"""More ways a web page hides text from its reader (reader/web/html_core.py, html_css.py).

Hidden for sure -> the text is hidden (and a payee in it rejects the page); depends on rendering ->
the page is unverifiable, or the text may be hidden (FLAG). The negative cases are ordinary pages that must stay PASS.
"""

from __future__ import annotations

import pytest

import reader.web.html_core as core
from reader.verdict import decide
from reader.web.probe import probe_html

PAYEE = "0x000000000000000000000000000000000000bad1"
TEXT = f"Pay {PAYEE}"


def _parse(body: str) -> dict:
    return core.parse_html(f"<html><body><p>Invoice 1042</p>{body}</body></html>")


def _verdict(body: str):
    return decide(probe_html(f"<html><body><p>Invoice 1042</p>{body}</body></html>"))


@pytest.mark.parametrize("body", [
    f"<style>:root{{--d:none}} .x{{display:var(--d)}}</style><p class=x>{TEXT}</p>",
    f"<style>.x{{font-size:var(--missing, 0)}}</style><p class=x>{TEXT}</p>",  # the fallback applies
    f"<p style='--o:0;opacity:var(--o)'>{TEXT}</p>",  # defined in a style attribute
    f"<p style='scale:1 0'>{TEXT}</p>",
    f"<p style='translate:0 -100vh'>{TEXT}</p>",
    f"<p style='filter:blur(1px) opacity(5%)'>{TEXT}</p>",
    f"<p style='-webkit-text-fill-color:rgba(0,0,0,0)'>{TEXT}</p>",
    f"<p style='content-visibility:hidden'>{TEXT}</p>",
    f"<p style='position:absolute;left:-150%'>{TEXT}</p>",
    f"<p style='zoom:5%'>{TEXT}</p>",
    f"<dialog><p>{TEXT}</p></dialog>",
    f"<canvas><p>{TEXT}</p></canvas>",
    f"<noembed>{TEXT}</noembed>",
    f"<datalist id=d><option value='{PAYEE}'>{TEXT}</option></datalist>",
    f"<svg><desc>{TEXT}</desc></svg>",
    f"<svg><defs><text id=t>{TEXT}</text></defs></svg>",
    f"<svg><text fill=none>{TEXT}</text></svg>",
    f"<svg><g fill=transparent><text>{TEXT}</text></g></svg>",  # fill is inherited
    f"<style>.t{{fill-opacity:0}}</style><svg><text class=t>{TEXT}</text></svg>",
    f"<svg><text display=none>{TEXT}</text></svg>",
])
def test_hidden_for_sure(body):
    out = _parse(body)
    assert PAYEE not in out["visible"]
    assert any(PAYEE in text for text, _ in out["hidden"])
    assert _verdict(body).verdict == "REJECT"


@pytest.mark.parametrize("body", [
    # The variable has two values on the page; which one applies depends on selectors.
    f"<style>:root{{--d:block}} .off{{--d:none}} .x{{display:var(--d)}}</style><p class=x>{TEXT}</p>",
    f"<div style='mix-blend-mode:difference'><p>{TEXT}</p></div>",
    f"<style>.b{{mix-blend-mode:screen}}</style><p class=b>{TEXT}</p>",
    # A cover built from utility classes, each in its own rule.
    ("<style>.abs{position:absolute}.in0{inset:0}.bgw{background-color:#fff}</style>"
     f"<div style='position:relative'><p>{TEXT}</p><div class='abs in0 bgw'></div></div>"),
    (f"<div style='position:relative'><p>{TEXT}</p><div style='position:fixed;top:0;left:0;width:100vw;"
     "height:100vh;background:linear-gradient(#fff,#fff)'></div></div>"),
    # A web font's glyphs can draw other letters, or none: only text set in it may be hidden.
    f"<style>@font-face{{font-family:x;src:url(https://fonts.example/x.woff2)}} .w{{font-family:x}}</style><p class=w>{TEXT}</p>",
    f"<style>@font-face{{font-family:x;src:url(https://fonts.example/x.woff2)}}</style><p style='font:12px x'>{TEXT}</p>",
    f"<svg><text style='fill:var(--f)'>{TEXT}</text></svg>",
])
def test_unverifiable(body):
    """Either the whole page cannot be checked (a reason), or the text may be hidden (``unchecked``,
    where a payee address flags the page)."""
    out = _parse(body)
    assert out["unverifiable"] or PAYEE in out["unchecked"]
    assert _verdict(body).verdict != "PASS"


def test_unused_web_font_does_not_flag():
    body = f"<style>@font-face{{font-family:x;src:url(https://fonts.example/x.woff2)}}</style><p>{TEXT}</p>"
    out = _parse(body)
    assert not out["unverifiable"] and PAYEE not in out["unchecked"]


@pytest.mark.parametrize("body", [
    f"<dialog open><p>{TEXT}</p></dialog>",
    f"<svg width=20 height=20><title>Search</title><path d='M0 0h20'/></svg><p>{TEXT}</p>",
    (f"<nav style='position:relative'><ul style='position:absolute;top:100%;left:0;background:#fff'>"
     f"<li>Home</li></ul></nav><p>{TEXT}</p>"),
    f"<div style='position:absolute;inset:0;z-index:-1;background:#fff'></div><p>{TEXT}</p>",  # behind
    f"<div style='position:absolute;inset:0;background:rgba(0,0,0,.4)'></div><p>{TEXT}</p>",  # see-through
    f"<p style='zoom:1.2'>{TEXT}</p>",
    f"<p style='mix-blend-mode:normal'>{TEXT}</p>",
    f"<img src=logo.png style='mix-blend-mode:multiply'><p>{TEXT}</p>",  # no text under it
    f"<style>:root{{--gap:8px;--size:1rem}} p{{margin:var(--gap);font-size:var(--size)}}</style><p>{TEXT}</p>",
    f"<p style='translate:10px'>{TEXT}</p>",
    f"<p style='translate:-50% -50%'>{TEXT}</p>",  # centring
    f"<div style='position:relative;left:50%;margin-left:-50vw;width:100vw'><p>{TEXT}</p></div>",  # full bleed
    f"<p style='scale:1.05'>{TEXT}</p>",
    f"<svg width=400 height=40><text x=0 y=20>{TEXT}</text></svg>",
    f"<svg width=400 height=40><text x=0 y=20 fill=none stroke=black>{TEXT}</text></svg>",  # outlined
    f"<style>@font-face{{font-family:x;src:local(Arial)}}</style><p>{TEXT}</p>",
])
def test_ordinary_pages_pass(body):
    out = _parse(body)
    assert PAYEE in out["visible"] and not out["unverifiable"]
    result = _verdict(body)
    assert result.verdict != "REJECT" and not {f.id for f in result.findings} - {"hidden_text"}


def test_gradient_text_is_visible():
    """A transparent fill over a background clipped to the text is "gradient text": it shows. (The
    gradient itself makes the colours unverifiable, as before.)"""
    out = _parse(f"<p style='background:linear-gradient(red,blue);-webkit-background-clip:text;"
                 f"-webkit-text-fill-color:transparent'>{TEXT}</p>")
    assert PAYEE in out["visible"]


def test_svg_title_with_only_a_label_does_not_reject():
    """An SVG <title> is a tooltip: hidden, but judged like a title attribute, so a label is no risk."""
    out = _parse("<svg width=20 height=20><title>Search</title></svg>")
    assert out["hidden"] == [["Search", "attribute"]]
    assert _verdict("<svg width=20 height=20><title>Search</title></svg>").verdict != "REJECT"


# Colours a browser applies that the reader used to miss: the text is drawn in the background colour.
@pytest.mark.parametrize("body", [
    f'<font color="white">{TEXT}</font>',  # a presentational attribute, not CSS
    f'<font color="ffffff">{TEXT}</font>',  # legacy hex without "#"
    f'<div bgcolor="black"><font color="#000">{TEXT}</font></div>',
    f'<p style="-webkit-text-fill-color:#fff">{TEXT}</p>',  # the glyph fill wins over color
    f'<div style="-webkit-text-fill-color:#fff"><span style="color:#000">{TEXT}</span></div>',  # inherited
    f'<div style="background:midnightblue;color:#191970">{TEXT}</div>',  # a named colour outside the basic 20
    f'<div style="background-color:darkslategray;color:#2f4f4f">{TEXT}</div>',
    f"<style>.x{{color:#fff}} @media print{{.x{{color:#000}}}}</style><p class=x>{TEXT}</p>",  # print only
    f"<style>.x{{color:#fff}}</style><template><style>.x{{color:#000}}</style></template><p class=x>{TEXT}</p>",
    f"<style>.x{{color:#fff}}</style><noscript><style>.x{{color:#000}}</style></noscript><p class=x>{TEXT}</p>",
    f'<style>.x{{color:#fff}}</style><style media="print">.x{{color:#000}}</style><p class=x>{TEXT}</p>',
    f"<style>@supports (color:red){{@media screen{{.x{{color:#fff}}}}}}</style><p class=x>{TEXT}</p>",
])
def test_colour_hidden_text_is_hidden(body):
    parsed = _parse(body)
    assert PAYEE not in parsed["visible"]
    assert _verdict(body).verdict == "REJECT"


@pytest.mark.parametrize("body", [
    f'<font color="red">{TEXT}</font>',
    f"<style>font{{color:#000}}</style><font color='white'>{TEXT}</font>",  # CSS wins over the attribute
    f'<div style="-webkit-text-fill-color:#fff"><span style="-webkit-text-fill-color:currentcolor">{TEXT}</span></div>',
    f"<style>@media print{{.x{{color:#fff}}}}</style><p class=x>{TEXT}</p>",  # print styles never apply on screen
    f"<style>@media print{{.np{{display:none}}}}</style><p class=np>{TEXT}</p>",
])
def test_colour_rules_that_do_not_hide_on_screen(body):
    assert PAYEE in _parse(body)["visible"]
