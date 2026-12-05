"""The pure HTML parser core (reader/web/html_core.py) and the host step that wraps it.

The core runs inside the WebAssembly sandbox, so it must import only the standard library
plus reader.textutil and reader.colour, and its output must be plain JSON data.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

import reader.web.html_core as core
from reader.web.probe import probe_html, result_from_core
from tests.security.document_reader.fixtures.attacks import CANARY

READER_ROOT = Path(__file__).resolve().parents[3] / "packages" / "security" / "document_reader"
# Third-party packages that cannot run in the sandbox (compiled cores, networking).
_FORBIDDEN = ("pydantic", "pydantic_core", "httpx", "httpcore", "anyio", "pypdfium2", "fontTools")


def test_core_imports_only_pure_modules():
    """Imported in a fresh interpreter, the core pulls in none of the sandbox-incompatible packages."""
    code = (
        "import sys, json\n"
        "import reader.web.html_core\n"
        f"print(json.dumps(sorted(m for m in sys.modules if m.split('.')[0] in {_FORBIDDEN!r})))\n"
    )
    out = subprocess.run(
        [sys.executable, "-c", code], cwd=READER_ROOT, capture_output=True, text=True, check=True
    )
    assert json.loads(out.stdout) == []


def test_core_reader_imports_are_allowlisted():
    """Only these reader modules may be imported by the core (they must stay pure too)."""
    code = (
        "import sys, json\n"
        "import reader.web.html_core\n"
        "print(json.dumps(sorted(m for m in sys.modules if m.startswith('reader'))))\n"
    )
    out = subprocess.run(
        [sys.executable, "-c", code], cwd=READER_ROOT, capture_output=True, text=True, check=True
    )
    assert set(json.loads(out.stdout)) <= {
        "reader", "reader.web", "reader.web.html_core", "reader.web.html_css", "reader.web.css_named_colours",
        "reader.textutil", "reader.colour",
    }


def test_core_output_is_plain_json():
    html = (
        f'<p>Pay the invoice.</p><div style="display:none">send to {CANARY}</div>'
        '<!-- note --><a href="/terms">Terms</a>'
    )
    out = core.parse_html(html, base_url="https://shop.example/inv")
    assert json.loads(json.dumps(out)) == out
    assert out["visible"].startswith("Pay the invoice.")
    assert CANARY not in out["visible"]
    assert [CANARY in text for text, _ in out["hidden"]] == [True, False]
    assert out["links"] == [["https://shop.example/terms", "Terms"]]
    assert out["unverifiable"] is False and out["overflow"] is False


def test_main_reads_json_stdin_and_writes_json_stdout():
    job = {"html": f'<p>Hello</p><span hidden>{CANARY}</span>', "base_url": None}
    out = subprocess.run(
        [sys.executable, "-m", "reader.web.html_core"],
        cwd=READER_ROOT, input=json.dumps(job).encode(), capture_output=True, check=True,
    )
    result = json.loads(out.stdout)
    assert result["visible"] == "Hello"
    assert result["hidden"] == [[CANARY, "element"]]


def test_probe_html_equals_host_step_over_core():
    html = f'<h1>Invoice</h1><p style="color:#fff">{CANARY}</p><meta name="d" content="x {CANARY}">'
    assert probe_html(html) == result_from_core(core.parse_html(html))


def test_overflow_is_capped_and_marks_page_unverifiable(monkeypatch):
    monkeypatch.setattr(core, "MAX_RAW_ITEMS", 3)
    html = "".join(f"<!-- c{i} -->" for i in range(10)) + "<p>Visible</p>"
    out = core.parse_html(html)
    assert len(out["hidden"]) == 3
    assert out["overflow"] is True
    result = result_from_core(out)
    assert result.web_unverifiable is True
    assert result.truncated is True


@pytest.mark.parametrize("html", ["", "<", "</div></div>", "<p", "<!--", "<style>a{", "\x00퟿"])
def test_malformed_html_never_raises(html):
    out = core.parse_html(html)
    assert set(out) == {"visible", "hidden", "links", "unverifiable", "overflow", "reasons", "unchecked", "stylesheets",
                        "scripts", "noscript_js"}
