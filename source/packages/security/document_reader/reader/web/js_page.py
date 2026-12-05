"""Whether a typed page needs JavaScript to show its text (#305), from what the WebAssembly parser saw.

The reader never runs a page's scripts itself. A page that shows (almost) nothing without them, an app
shell, a "please enable JavaScript" page or a stub served to programs, is opened by the installed
browser instead and printed to a PDF (reader/browser/), which then goes through the PDF pipeline.
"""

from __future__ import annotations

from reader.limits import JS_FEW_WORDS, JS_NOSCRIPT_WORDS


def needs_javascript(core: dict) -> bool:
    """True for a page whose visible text without JavaScript is (nearly) empty, or that has scripts and
    a <noscript> asking for JavaScript and little text. ``core``: the validated parser output."""
    words = len(str(core.get("visible", "")).split())
    if words < JS_FEW_WORDS:
        return True
    scripts = core.get("scripts", 0)
    return isinstance(scripts, int) and scripts > 0 and core.get("noscript_js") is True and words < JS_NOSCRIPT_WORDS
