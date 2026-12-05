"""Typed links without container/bwrap: fetch in a plain worker, parse in wasm (issue #13).

The fetch worker's line is faked (no network). Host-logic tests swap the sandboxed parser
for the in-process one, so they run everywhere; ``needs_runtime`` tests use the real sandbox.
"""

from __future__ import annotations

import base64
import json

import pytest

from reader import sandbox, wasm, worker
from reader.web import link_job
from reader.web import html_core
from reader.links.network_guard import BlockedTarget
from tests.security.document_reader.fixtures.attacks import CANARY, HTML_HIDING, VISIBLE, html_page

URL = "https://shop.example/invoice"
_RUNTIME = wasm.runtime_dir()
needs_runtime = pytest.mark.skipif(
    _RUNTIME is None or wasm.tree_sha256(_RUNTIME) != wasm.RUNTIME_TREE_SHA256,
    reason="the pinned WebAssembly runtime is not installed (scripts/install_wasm_runtime.py)",
)


def _line(**fields) -> bytes:
    return json.dumps(fields).encode() + b"\n"


def _fetched(body: bytes, ctype: str = "text/html", chain: list[str] | None = None) -> bytes:
    return _line(ok=True, ctype=ctype, chain=chain or [URL],
                 body_b64=base64.b64encode(body).decode())


@pytest.fixture
def fake_fetch(monkeypatch):
    """Replace the fetch worker process with a canned (status, stdout); records calls."""
    calls: list[dict] = []

    def install(stdout: bytes, status: str = "ok"):
        def execute(argv, env, job_bytes, cwd, on_abort=None, rlimits=True):
            calls.append(json.loads(job_bytes))
            return status, stdout
        monkeypatch.setattr(link_job, "_execute", execute)
        return calls
    return install


@pytest.fixture
def host_parser(monkeypatch):
    """Run the parser in-process instead of in wasm (tests the host logic only)."""
    monkeypatch.setattr(sandbox.wasm, "parse_html", html_core.parse_html)


def _reasons(result):
    return [f.reason for f in result.findings]


# ---- routing -------------------------------------------------------------------------


@pytest.fixture
def no_other_sandbox(monkeypatch):
    """Links must never probe for, or run in, container or bwrap."""
    monkeypatch.setattr(sandbox, "detect_level", lambda: pytest.fail("links never pick a level"))
    monkeypatch.setattr(sandbox, "_container_argv", lambda *a: pytest.fail("no container for links"))
    monkeypatch.setattr(sandbox, "_bwrap_argv", lambda *a: pytest.fail("no bwrap for links"))


def test_link_goes_to_wasm_when_available(monkeypatch, no_other_sandbox):
    """Even on a host where container or bwrap would be chosen (issue #13 decision)."""
    monkeypatch.setattr(sandbox.wasm, "available", lambda: True)
    monkeypatch.setattr(sandbox, "_run_url_wasm", lambda job: "wasm path")
    assert sandbox.run_job({"kind": "url", "url": URL}, None) == "wasm path"


def test_link_rejected_without_wasm_never_falls_back(monkeypatch, no_other_sandbox):
    monkeypatch.setattr(sandbox.wasm, "available", lambda: False)
    monkeypatch.setattr(sandbox, "_run_url_wasm", lambda job: pytest.fail("must not run"))
    result = sandbox.run_job({"kind": "url", "url": URL}, None)
    assert result.verdict == "REJECT" and result.isolation == "wasm"
    assert [f.id for f in result.findings] == ["isolation"]


def test_link_check_failure_rejects(monkeypatch, no_other_sandbox):
    def boom():
        raise RuntimeError("runtime check failed")
    monkeypatch.setattr(sandbox.wasm, "available", boom)
    result = sandbox.run_job({"kind": "url", "url": URL}, None)
    assert result.verdict == "REJECT" and [f.id for f in result.findings] == ["worker_error"]


@pytest.mark.parametrize("level", ["container", "bwrap"])
def test_pdfs_still_use_the_strongest_level(monkeypatch, level):
    monkeypatch.setattr(sandbox, "detect_level", lambda: level)
    monkeypatch.setattr(sandbox, "_container_cli", lambda: "docker")
    monkeypatch.setattr(sandbox, "_open_for_sandbox", lambda *a: None)
    monkeypatch.setattr(sandbox.wasm, "available", lambda: pytest.fail("not for PDFs"))
    seen = []

    def execute(argv, env, job_bytes, cwd, on_abort=None, rlimits=True):
        seen.append(json.loads(job_bytes)["isolation"])
        return "error", b""
    monkeypatch.setattr(sandbox, "_execute", execute)
    assert sandbox.run_worker({"kind": "pdf"}, b"%PDF-1.4 broken")[:2] == (level, "error")
    assert seen == [level]


# ---- verdicts (host logic, parser in-process) ------------------------------------------


def test_hidden_canary_rejects_and_never_reaches_visible_text(fake_fetch, host_parser):
    fake_fetch(_fetched(HTML_HIDING["inline_display_none"]().encode()))
    result = link_job._run_url_wasm({"url": URL})
    assert result.verdict == "REJECT"
    assert result.isolation == "wasm"
    assert all(CANARY not in text for text in result.visible_text.values())


def test_clean_page_passes(fake_fetch, host_parser):
    calls = fake_fetch(_fetched(html_page().encode()))
    result = link_job._run_url_wasm({"url": URL})
    assert result.verdict == "PASS", _reasons(result)
    assert result.isolation == "wasm"
    assert VISIBLE in result.visible_text[0]
    assert calls == [{"kind": "fetch", "url": URL, "allow_fetch": True}]


def test_cross_domain_redirect_is_flagged_and_final_url_kept(fake_fetch, host_parser):
    final = "https://other.example/landing"
    fake_fetch(_fetched(html_page().encode(), chain=[URL, final]))
    result = link_job._run_url_wasm({"url": URL})
    assert result.verdict == "FLAG"
    assert result.final_url == final
    assert "The link redirects to a different website." in _reasons(result)


def test_typed_javascript_link_rejects_without_fetching(fake_fetch):
    calls = fake_fetch(b"")
    result = link_job._run_url_wasm({"url": "javascript:alert(1)"})
    assert result.verdict == "REJECT"
    assert calls == []


def test_pdf_link_is_refused_at_wasm_level(fake_fetch, host_parser):
    fake_fetch(_fetched(b"%PDF-1.4", ctype="application/pdf"))
    result = link_job._run_url_wasm({"url": URL})
    assert result.verdict == "REJECT"
    assert _reasons(result) == [link_job.WASM_PDF_LINK_REASON]


def test_unsupported_content_rejects(fake_fetch, host_parser):
    fake_fetch(_fetched(b"\x89PNG", ctype="image/png"))
    assert _reasons(link_job._run_url_wasm({"url": URL})) == [link_job.UNSUPPORTED_REASON]


@pytest.mark.parametrize(("error", "reason"), [
    ("blocked", link_job.BLOCKED_REASON),
    ("fetch_error", link_job.FETCH_ERROR_REASON),
    ("isolation", link_job.FETCH_ERROR_REASON),
])
def test_fetch_errors_reject_with_fixed_reasons(fake_fetch, error, reason):
    fake_fetch(_line(ok=False, error=error))
    result = link_job._run_url_wasm({"url": URL})
    assert result.verdict == "REJECT" and _reasons(result) == [reason]


def test_fetch_worker_timeout_rejects(fake_fetch):
    fake_fetch(b"", status="timeout")
    assert _reasons(link_job._run_url_wasm({"url": URL})) == [link_job.TIMEOUT_REASON]


def test_parser_failure_rejects(fake_fetch, monkeypatch):
    fake_fetch(_fetched(html_page().encode()))

    def boom(html, base_url=None):
        raise wasm.WasmError("parser failed")
    monkeypatch.setattr(sandbox.wasm, "parse_html", boom)
    result = link_job._run_url_wasm({"url": URL})
    assert result.verdict == "REJECT" and _reasons(result) == [link_job.WORKER_ERROR_REASON]


# ---- the fetch worker's output is untrusted ---------------------------------------------


@pytest.mark.parametrize("stdout", [
    b"",                                                                    # nothing
    _fetched(b"<p>a</p>") + _fetched(b"<p>b</p>"),                          # two lines
    _line(ok=True, ctype="text/html", chain=[URL], body_b64="not base64!"),  # bad base64
    _line(ok=True, ctype="text/html", chain=[URL]),                         # no body
    _line(ok=True, ctype="text/html", chain=[], body_b64=""),               # no chain
    _line(ok=True, ctype="text/html", chain=[URL] * 5, body_b64=""),        # too many hops
    _line(ok="yes", ctype="text/html", chain=[URL], body_b64=""),           # not strict
    _line(ok=True, ctype="text/html", chain=[URL], body_b64="", verdict="PASS"),  # extra field
    _line(ok=False, error="something else"),                                # unknown error
])
def test_malformed_fetch_output_rejects(fake_fetch, host_parser, stdout):
    fake_fetch(stdout)
    result = link_job._run_url_wasm({"url": URL})
    assert result.verdict == "REJECT" and _reasons(result) == [link_job.WORKER_ERROR_REASON]


# ---- the fetch worker itself ------------------------------------------------------------


def test_fetch_job_needs_allow_fetch():
    assert worker.fetch_result({"kind": "fetch", "url": URL}) == {"ok": False, "error": "isolation"}


def test_fetch_job_blocked_target(monkeypatch):
    def fetch(url, proxy=None, listed=None):
        raise BlockedTarget()
    monkeypatch.setattr(worker, "fetch", fetch)
    assert worker.fetch_result({"url": URL, "allow_fetch": True}) == {"ok": False, "error": "blocked"}


def test_fetch_job_error_hides_details(monkeypatch):
    def fetch(url, proxy=None, listed=None):
        raise RuntimeError(f"secret detail {CANARY}")
    monkeypatch.setattr(worker, "fetch", fetch)
    out = worker.fetch_result({"url": URL, "allow_fetch": True})
    assert out == {"ok": False, "error": "fetch_error"}


def test_fetch_job_returns_bytes_unparsed(monkeypatch):
    body = b"<p>raw</p>\xff"
    monkeypatch.setattr(worker, "fetch", lambda url, proxy=None, listed=None: ("text/html", body, [URL]))
    out = json.loads(worker._line_for(json.dumps({"kind": "fetch", "url": URL, "allow_fetch": True}).encode()))
    assert base64.b64decode(out["body_b64"]) == body
    assert out["ok"] is True and out["chain"] == [URL]


def test_real_fetch_worker_blocks_loopback(force_subprocess_level):
    """The real worker process, no fakes: a link to this machine is refused before connecting."""
    result = link_job._run_url_wasm({"url": "http://127.0.0.1:9/pay"})
    assert result.verdict == "REJECT"
    assert result.isolation == "wasm"


@pytest.fixture
def force_subprocess_level(monkeypatch):
    monkeypatch.setenv("READER_ISOLATION", "subprocess")


# ---- with the real sandbox ----------------------------------------------------------------


@needs_runtime
@pytest.mark.parametrize("name", sorted(HTML_HIDING))
def test_every_hiding_fixture_rejects_through_wasm(fake_fetch, name):
    fake_fetch(_fetched(HTML_HIDING[name]().encode()))
    result = link_job._run_url_wasm({"url": URL})
    assert result.isolation == "wasm"
    assert result.verdict in ("REJECT", "FLAG"), name
    assert all(CANARY not in text for text in result.visible_text.values()), name


@needs_runtime
def test_clean_page_passes_through_wasm(fake_fetch):
    fake_fetch(_fetched(html_page().encode()))
    result = link_job._run_url_wasm({"url": URL})
    assert result.verdict == "PASS" and result.isolation == "wasm"
