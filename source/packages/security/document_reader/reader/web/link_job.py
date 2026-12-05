"""Typed links: download in a plain worker process (which never parses the page), then parse the HTML
in the WebAssembly sandbox, at every isolation level (issue #13). PDF links are refused.

A page that shows (almost) no text without JavaScript (reader/web/js_page.py) is then opened in the
installed browser, through the guard proxy, and printed to a PDF that the PDF pipeline checks (#305,
reader/browser/). A page the parser already rejects is never opened.
"""

from __future__ import annotations

import base64
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Literal
from urllib.parse import urlsplit

from agent_core import settings
from agent_core.providers.egress import PROXY_ENV, EgressConfigError, direct_allowed, isolated, parse_proxy_url
from pydantic import BaseModel, ConfigDict, Field

from reader import wasm
from reader.models import Finding, LinkRef, WorkerResult
from reader.limits import MAX_INPUT_BYTES
from reader.verdict import verdict_of
from reader.web.js_page import needs_javascript
from reader.sandbox_argv import _child_env, _worker_argv
from reader.sandbox_exec import TIMEOUT_REASON, _execute, _make_temp_dir, _reject, _remove
from reader.links import scam_list
from reader.links.check import link_findings, loose_domain, typed_listed, typed_scam_finding
from reader.verdict import decide
from reader.web.probe import result_from_core

WORKER_ERROR_REASON = "The document could not be checked safely, so it was not used. Try again, or use a different copy of it."
BLOCKED_REASON = "The link points to a private or local network address, so it was not opened. Use a public link instead."
FETCH_ERROR_REASON = (
    "The link could not be opened safely: the site may be down, slow or too large. "
    "Check the link in your browser, or save the page as a PDF and upload that."
)
PRIVATE_CONNECTION_REASON = (
    "The private connection that hides your internet address is not working, so the link was not opened. "
    "Try again in a moment, or choose to open it without hiding your address."
)
UNSUPPORTED_REASON = "The link does not lead to a web page or a PDF, so it cannot be checked. Use a link to a page or a PDF."
HTML_TYPES = frozenset({"text/html", "application/xhtml+xml"})

# Pages that build their text with JavaScript (#305): opened in the installed browser, printed to a PDF.
JS_NEEDS_BOX_REASON = (
    "This page builds its text with JavaScript, and reading it needs the locked reader box, so its text was "
    "not checked. On Linux, install bubblewrap; otherwise copy the page's text into your message."
)
JS_NO_BROWSER_REASON = (
    "This page builds its text with JavaScript, and no Chrome, Edge, Chromium or Brave was found to open it, "
    "so its text was not checked. Install one of them, or copy the page's text into your message."
)
JS_NOT_LOADED_REASON = (
    "This page builds its text with JavaScript, and it could not be opened in the browser in time, so its "
    "text was not checked. Try again, or copy the page's text into your message."
)
JS_LOCAL_REASON = (
    "While it loaded, the page tried to reach this computer or your local network, and that was blocked. "
    "Treat what it says with care."
)
JS_SCAM_REASON = (
    "While it loaded, the page tried to reach a site on the scam list, and that was blocked. "
    "Treat what it says with care."
)


def typed_findings(url: str) -> list[Finding]:
    """The link checks of a typed link; a listed site always blocks (never opened)."""
    found = link_findings(LinkRef(url=url, anchor_text=None, source="typed"))
    return found + [typed_scam_finding()] if typed_listed(url) else found


def _decode_html(body: bytes) -> str:
    try:
        return body.decode("utf-8-sig")
    except UnicodeDecodeError:
        return body.decode("cp1252", errors="replace")


def _redirect_findings(chain: list[str]) -> list[Finding]:
    """Heuristics for every hop after the first, plus one flag if the site changed."""
    findings: list[Finding] = []
    for hop in chain[1:]:
        findings += link_findings(LinkRef(url=hop, anchor_text=None, source="typed"))
    domains = {loose_domain(urlsplit(hop).hostname or "") for hop in chain}
    if len(domains) > 1:
        findings.append(Finding(id="cross_domain_redirect", severity="flag", page=None,
                                reason="The link redirects to a different website."))
    return findings


WASM_PDF_LINK_REASON = "This link is a PDF. Download it and attach the file instead."
_MAX_BODY_B64 = (MAX_INPUT_BYTES + 2) // 3 * 4

# External style sheets are downloaded like the page (through the proxy, never parsed outside the
# sandbox), so their rules are checked too; a sheet that is not read leaves hidden text possible, and
# the reason says why. Font services (Google Fonts) and the site's own sheets are the usual ones.
MAX_SHEETS = 5
MAX_SHEET_BYTES = 512 * 1024
SHEETS_BUDGET_S = 8.0
# error-message-ok: the end of a sentence in verdict.py's visibility reason, which adds the next step
SHEET_NOT_WEB = "was not read: it is not an http(s) address"
# error-message-ok: the end of a sentence in verdict.py's visibility reason, which adds the next step
SHEET_TOO_MANY = f"was not read: only the first {MAX_SHEETS} style sheets are read"
# error-message-ok: the end of a sentence in verdict.py's visibility reason, which adds the next step
SHEET_FAILED = "could not be downloaded"
# error-message-ok: the end of a sentence in verdict.py's visibility reason, which adds the next step
SHEET_NOT_CSS = "was not read: the site did not send a style sheet"
# error-message-ok: the end of a sentence in verdict.py's visibility reason, which adds the next step
SHEET_SLOW = "was not read: the other style sheets took too long"


class _Fetched(BaseModel):
    """The fetch worker's line. It ran with the network and no sandbox, so it is checked."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    ok: bool
    error: Literal["scam", "blocked", "fetch_error", "isolation", "private_connection"] | None = None
    ctype: str | None = Field(default=None, max_length=200)
    chain: list[str] = Field(default_factory=list, max_length=4)  # fetch(): 3 redirects + 1
    body_b64: str | None = Field(default=None, max_length=_MAX_BODY_B64)


def _with_proxy(job: dict, direct: bool | None = None) -> dict:
    """The job plus LLM_PROXY_URL when it is set: the worker gets a minimal environment, so the
    proxy travels in the job, with the reader's own SOCKS user name so Tor gives links their own circuit
    (#259). An unusable value is passed on as it is: the worker then opens nothing. ``direct`` (default:
    egress.direct_allowed()): the user allowed this link to be opened directly if the proxy cannot be
    used (#260)."""
    proxy = os.environ.get(PROXY_ENV, "").strip()
    if not proxy:
        return job
    try:
        proxy = isolated(parse_proxy_url(proxy).proxy_url or proxy, "reader")
    except EgressConfigError:
        pass
    allowed = direct_allowed() if direct is None else direct
    return {**job, "proxy": proxy, **({"allow_direct": True} if allowed else {})}


def _with_scam_sites(job: dict) -> dict:
    """The job plus the file of the scam list in use (#188), so the fetch worker opens no redirect
    to a listed site. Nothing is added while no list is loaded."""
    path = scam_list.current().path
    return {**job, "scam_sites": path} if path else job


def _parse_fetch(stdout: bytes) -> tuple[str, bytes, list[str]] | str:
    """(media type, body, chain) or an error code. ``ValueError`` if malformed."""
    lines = [line for line in stdout.splitlines() if line.strip()]
    if len(lines) != 1:
        # error-message-ok: internal; the caller turns any failure into the fixed worker_error REJECT
        raise ValueError("expected exactly one result line")
    out = _Fetched.model_validate_json(lines[0])
    if not out.ok:
        return out.error or "fetch_error"
    if out.ctype is None or out.body_b64 is None or not out.chain:
        # error-message-ok: internal; the caller turns any failure into the fixed worker_error REJECT
        raise ValueError("incomplete fetch result")
    return out.ctype, base64.b64decode(out.body_b64, validate=True), out.chain


def _fetch_in_worker(url: str, max_bytes: int | None = None, direct: bool | None = None) -> tuple[str, bytes, list[str]] | str:
    """Download one URL in a plain worker process (never parsed there): (media type, body, chain)
    or an error code (``scam``, ``blocked``, ``fetch_error``, ``private_connection``, ``timeout``,
    ``worker_error``). ``direct``: as for _with_proxy (a style sheet's thread passes its page's)."""
    work_dir = _make_temp_dir()
    try:
        job = _with_scam_sites(_with_proxy({"kind": "fetch", "url": url, "allow_fetch": True}, direct))
        if max_bytes is not None:  # a style sheet: its own cap, and gzip unpacked within it
            job["max_bytes"] = max_bytes
            job["gzip_ok"] = True
        status, stdout = _execute(_worker_argv(), _child_env(), json.dumps(job).encode("utf-8"), work_dir, None)
        if status == "timeout":
            return "timeout"
        if status != "ok":
            return "worker_error"
        return _parse_fetch(stdout)
    except Exception:  # noqa: BLE001 - fail closed, never leak details
        return "worker_error"
    finally:
        _remove(work_dir)


def _host(url: str) -> str:
    try:
        return (urlsplit(url).hostname or "").lower()
    except ValueError:
        return ""


def _stylesheets(found: list[list], deadline: float) -> tuple[dict[str, str], dict[str, str]]:
    """Download the page's style sheets (``found``: the parser's [href, read] pairs), the scam list
    and the private-address guard applying as for the page. Returns (sheets by href, why each other
    one was not read). The first ``MAX_SHEETS`` are downloaded at the same time, each in its own worker."""
    sheets: dict[str, str] = {}
    notes: dict[str, str] = {}
    wanted: list[str] = []
    for href, _ in found:
        if href in notes or href in wanted:
            continue
        if urlsplit(href).scheme not in ("http", "https") or not _host(href):
            notes[href] = SHEET_NOT_WEB
        elif len(wanted) >= MAX_SHEETS:
            notes[href] = SHEET_TOO_MANY
        elif time.monotonic() > deadline:
            notes[href] = SHEET_SLOW
        else:
            wanted.append(href)
    if not wanted:
        return sheets, notes
    direct = direct_allowed()  # the pool's threads do not see the request's context
    with ThreadPoolExecutor(max_workers=len(wanted)) as pool:
        results = list(pool.map(lambda href: _fetch_in_worker(href, MAX_SHEET_BYTES, direct), wanted))
    for href, got in zip(wanted, results, strict=True):
        if isinstance(got, str):
            notes[href] = SHEET_FAILED
        elif got[0] != "text/css":
            notes[href] = SHEET_NOT_CSS
        else:
            sheets[href] = got[1].decode("utf-8", errors="replace")
    return sheets, notes


def javascript_pages_on() -> bool:
    """ethps.toml ``document_reader.javascript_pages`` (env ETHPS_READER_JAVASCRIPT)."""
    return settings.get("document_reader.javascript_pages") is True


def _with_findings(result: WorkerResult, extra: list[Finding]) -> WorkerResult:
    """``result`` with ``extra`` findings it does not have yet, and its verdict worked out again."""
    findings = list(result.findings) + [f for f in extra if f not in result.findings]
    verdict = verdict_of(findings)
    return result.model_copy(update={"findings": findings, "verdict": verdict,
                                     "visible_text": {} if verdict == "REJECT" else result.visible_text})


def _js_flag(reason: str, id_: str = "javascript_not_read") -> Finding:
    return Finding(id=id_, severity="flag", page=None, reason=reason)


def _javascript_page(url: str, html_result: WorkerResult, extra: list[Finding]) -> WorkerResult:
    """A typed page that needs JavaScript (#305): printed to a PDF by the installed browser, then checked by
    the PDF pipeline like an upload, with the link's own findings (``extra``) added. When it cannot be,
    the page keeps what the reader saw without JavaScript (``html_result``) and a flag says why."""
    # Imported here: reader.sandbox and the PDF pipeline import this module.
    from reader import sandbox
    from reader.browser.client import print_page
    from reader.browser.find import find_browser
    from reader.documents.pipeline import check_pdf

    if sandbox.detect_level() == "subprocess":  # PDFs are opened only in the locked box (#304)
        return _with_findings(html_result, [_js_flag(JS_NEEDS_BOX_REASON)])
    browser = find_browser()
    if browser is None:
        return _with_findings(html_result, [_js_flag(JS_NO_BROWSER_REASON)])
    printed = print_page(url, browser)
    if printed.error == "private_connection":
        return _reject("private_connection", PRIVATE_CONNECTION_REASON, "wasm")
    if printed.pdf is None:
        return _with_findings(html_result, [_js_flag(JS_NOT_LOADED_REASON)])
    found = list(extra)
    if printed.counts.get("blocked_private"):
        found.append(_js_flag(JS_LOCAL_REASON, "javascript_reached_local"))
    if printed.counts.get("blocked_scam"):
        found.append(_js_flag(JS_SCAM_REASON, "javascript_reached_scam_site"))
    return _with_findings(check_pdf(printed.pdf), found)


def _run_url_wasm(job: dict) -> WorkerResult:
    """A typed link, at every isolation level: download it in a plain worker process (which
    never parses the page), then parse the HTML in the WebAssembly sandbox. The verdict
    is computed here from the validated parser output. PDF links are refused."""
    iso = "wasm"
    url = job.get("url")
    if not isinstance(url, str):
        return _reject("worker_error", WORKER_ERROR_REASON, iso)
    typed = typed_findings(url)
    if any(f.severity == "reject" for f in typed):
        return WorkerResult(verdict="REJECT", findings=typed,
                            removed={"hiddenItems": 0},
                            visible_text={}, isolation=iso)
    fetched = _fetch_in_worker(url)
    if fetched == "timeout":
        return _reject("timeout", TIMEOUT_REASON, iso)
    if fetched == "worker_error":
        return _reject("worker_error", WORKER_ERROR_REASON, iso)
    if isinstance(fetched, str):
        if fetched == "scam":
            return WorkerResult(verdict="REJECT", findings=[*typed, typed_scam_finding()],
                                removed={"hiddenItems": 0},
                                visible_text={}, isolation=iso)
        if fetched == "blocked":
            return _reject("private_target", BLOCKED_REASON, iso)
        if fetched == "private_connection":
            return _reject("private_connection", PRIVATE_CONNECTION_REASON, iso)
        return _reject("fetch_error", FETCH_ERROR_REASON, iso)
    ctype, body, chain = fetched
    final_url = chain[-1]
    extra = typed + _redirect_findings(chain)
    if ctype == "application/pdf":
        result = _reject("isolation", WASM_PDF_LINK_REASON, iso)
    elif ctype in HTML_TYPES:
        try:
            html = _decode_html(body)
            core = wasm.parse_html(html, base_url=final_url)
            sheets, notes = _stylesheets(core["stylesheets"], time.monotonic() + SHEETS_BUDGET_S)
            if sheets:
                core = wasm.parse_html(html, base_url=final_url, sheets=sheets)
            result = decide(result_from_core(core, final_url, notes), isolation=iso, extra_findings=extra)
        except Exception:  # noqa: BLE001 - WasmError or anything else: fail closed
            return _reject("worker_error", WORKER_ERROR_REASON, iso)
        if result.verdict != "REJECT" and javascript_pages_on() and needs_javascript(core):
            result = _javascript_page(url, result, extra)
    else:
        result = _reject("unsupported_content", UNSUPPORTED_REASON, iso)
    if final_url != url:
        result = result.model_copy(update={"final_url": final_url})
    return result
