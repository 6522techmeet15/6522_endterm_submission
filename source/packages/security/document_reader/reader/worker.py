"""Quarantine worker: one JSON job on stdin -> one JSON line on stdout.

``{"kind": "pdf", "path": "...", "isolation": ..., <limits>}``: draw the PDF with pdfium
(reader/documents/render_worker.py) and answer its ``RenderResult``; a render failure answers
``{"status": "unreadable"}``, never exception details (they may quote the document or the path).
The worker decides nothing: the host checks what it returns and makes the verdict.

``{"kind": "fetch", "url": "...", "allow_fetch": true}``: download one typed link, no parsing; the line is
then a ``fetch_result`` (bytes base64) and the page is parsed in the WebAssembly sandbox (reader/web/link_job.py).
It may carry ``"proxy"`` (LLM_PROXY_URL, from the host: the worker's environment is kept minimal); the
download then goes through it. When the proxy fails, a direct retry requires
``"allow_direct": true`` from the user. Otherwise the result is ``private_connection``. It may also carry
``"scam_sites"``: the file of the scam list the host uses (#188); a hop to a listed site is then never opened.
Always exits 0 with one line.
"""

from __future__ import annotations

import base64
import json
import os
import sys
import time
from typing import Callable

from agent_core.providers.egress import EgressConfigError, parse_proxy_url

from reader.documents.models import RenderResult
from reader.documents.render_worker import render
from reader.limits import MAX_INPUT_BYTES
from reader.links.network_guard import BlockedTarget
from reader.web.probe import ProxyFetchError, fetch
from reader.links.scam_list import ListedSite, ScamSites, read_list_file

UNREADABLE = RenderResult(status="unreadable")


def _test_hooks(job: dict) -> None:
    """Sandbox tests only: honoured when env ``READER_TEST_HOOKS=1``, else ignored."""
    if os.environ.get("READER_TEST_HOOKS") != "1":
        return
    if job.get("debug_crash") is True:
        os._exit(70)  # simulate a hard crash: no output, non-zero exit
    sleep = job.get("debug_sleep")
    if isinstance(sleep, (int, float)) and not isinstance(sleep, bool) and sleep > 0:
        time.sleep(float(sleep))


def run(raw_job: bytes) -> RenderResult:
    """Draw the job's PDF; ``unreadable`` for anything that is not a good pdf job or fails."""
    try:
        job = json.loads(raw_job.decode("utf-8"))
        if not isinstance(job, dict):
            raise ValueError("job is not an object")
        _test_hooks(job)
        if job.get("kind") != "pdf" or not isinstance(job.get("path"), str):
            # error-message-ok: internal job validation, returned to the host as unreadable
            raise ValueError("not a pdf job")
        return render(job["path"], job)
    except Exception:  # noqa: BLE001 - fail closed, never leak details
        return UNREADABLE


class PrivateFetchError(Exception):
    """The proxy could not be used and the job does not allow a direct download: nothing was opened."""


def job_proxy(job: dict) -> str | None:
    """The job's usable proxy. The caller distinguishes an invalid setting from no proxy."""
    raw = job.get("proxy")
    try:
        return parse_proxy_url(raw if isinstance(raw, str) else "").proxy_url
    except EgressConfigError:
        return None


def job_listed(job: dict) -> Callable[[str], bool] | None:
    """The scam list the host named (``scam_sites``), or None. Raises when it cannot be read: the
    host has a list, so the fetch fails rather than going ahead without it."""
    path = job.get("scam_sites")
    if path is None:
        return None
    if not isinstance(path, str):
        # error-message-ok: internal; the caller turns it into the fixed fetch_error
        raise ValueError("scam_sites is not a path")
    return ScamSites(read_list_file(path)).listed


def _fetch(url: str, job: dict) -> tuple[str, bytes, list[str]]:
    """fetch() through the job's proxy; directly when there is none, or when it cannot be used and the
    job allows it (``allow_direct``), else PrivateFetchError. The scam list applies either way."""
    proxy, listed = job_proxy(job), job_listed(job)
    cap = job.get("max_bytes")  # a style sheet's smaller limit; pages use fetch()'s own
    if cap is not None and (not isinstance(cap, int) or isinstance(cap, bool) or not 0 < cap <= MAX_INPUT_BYTES):
        # error-message-ok: internal; the caller turns it into the fixed fetch_error
        raise ValueError("max_bytes out of range")
    # A style sheet (it has its own cap) may come gzipped; a page never may.
    limit = {"max_bytes": cap, "gzip_ok": job.get("gzip_ok") is True} if cap is not None else {}
    if job.get("proxy") and not proxy and job.get("allow_direct") is not True:
        raise PrivateFetchError  # a proxy setting that cannot be used never means "directly"
    if proxy:
        try:
            return fetch(url, proxy=proxy, listed=listed, **limit)
        except ProxyFetchError:
            if job.get("allow_direct") is not True:
                raise PrivateFetchError from None
    return fetch(url, listed=listed, **limit)


def fetch_result(job: dict) -> dict:
    """Download the one typed URL and return it without parsing it. Never raises; errors
    are fixed codes (``scam``, ``blocked``, ``fetch_error``, ``isolation``, ``private_connection``), never
    exception text."""
    if job.get("allow_fetch") is not True:
        return {"ok": False, "error": "isolation"}
    url = job.get("url")
    if not isinstance(url, str):
        return {"ok": False, "error": "fetch_error"}
    try:
        ctype, body, chain = _fetch(url, job)
    except ListedSite:
        return {"ok": False, "error": "scam"}
    except BlockedTarget:
        return {"ok": False, "error": "blocked"}
    except PrivateFetchError:
        return {"ok": False, "error": "private_connection"}
    except Exception:  # noqa: BLE001 - never echo response or exception text
        return {"ok": False, "error": "fetch_error"}
    return {"ok": True, "ctype": ctype, "chain": chain,
            "body_b64": base64.b64encode(body).decode("ascii")}


def _line_for(raw: bytes) -> bytes:
    try:
        job = json.loads(raw.decode("utf-8"))
    except Exception:  # noqa: BLE001 - run() turns this into unreadable
        job = None
    if isinstance(job, dict) and job.get("kind") == "fetch":
        return json.dumps(fetch_result(job), ensure_ascii=True).encode("utf-8")
    try:
        return run(raw).model_dump_json().encode("utf-8")
    except Exception:  # noqa: BLE001
        return UNREADABLE.model_dump_json().encode("utf-8")


def main() -> int:
    """Write exactly one UTF-8 JSON line to the real stdout, whatever happens.

    While the job runs, ``sys.stdout`` points at stderr so stray library prints
    cannot add lines. The line is written as UTF-8 bytes, whatever the console
    encoding is (e.g. cp1252 on Windows).
    """
    out = sys.stdout
    sys.stdout = sys.stderr
    try:
        try:
            raw = sys.stdin.buffer.read()
        except Exception:  # noqa: BLE001
            raw = b""  # fails JSON parsing in run() -> worker_error
        line = _line_for(raw)
    finally:
        sys.stdout = out
    out.flush()
    out.buffer.write(line + b"\n")
    out.buffer.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
