"""The host side of printing a JavaScript page (#305): starts the print job (reader/browser/print_job.py)
and checks its one line. The job ran a browser on a hostile page, so nothing it returns is believed: the
line must match ``_Printed`` exactly and the PDF must start like a PDF and fit the upload limit. Any
other answer is a fixed error code.
"""

from __future__ import annotations

import base64
import json
import os
import sys
from dataclasses import dataclass, field
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from reader.documents.front_door import kind_of
from reader.limits import JS_PRINT_JOB_TIME_S, MAX_INPUT_BYTES
from reader.sandbox_argv import _child_env
from reader.sandbox_exec import _execute, _make_temp_dir, _remove
from reader.web.link_job import _with_proxy, _with_scam_sites

_MAX_PDF_B64 = (MAX_INPUT_BYTES + 2) // 3 * 4
_COUNT = Field(default=0, ge=0, le=10**9)
Error = Literal["timeout", "browser_error", "no_pdf", "too_large", "private_connection", "fetch_error", "worker_error"]


class _Printed(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    ok: bool
    error: Error | None = None
    pdf_b64: str | None = Field(default=None, max_length=_MAX_PDF_B64)
    connections: int = _COUNT
    bytes: int = _COUNT
    blocked_private: int = _COUNT
    blocked_scam: int = _COUNT
    blocked_other: int = _COUNT
    proxy_down: int = _COUNT
    over_cap: int = _COUNT


@dataclass(frozen=True)
class Printed:
    """The checked answer: ``pdf`` or ``error``, and what the guard proxy refused while the page loaded."""

    pdf: bytes | None = None
    error: Error | None = None
    counts: dict[str, int] = field(default_factory=dict)


def _print_argv() -> list[str]:
    # -s: no user site-packages; -P: do not put the cwd on sys.path (as the fetch worker).
    return [sys.executable, "-s", "-P", "-m", "reader.browser.print_job"]


def _print_env() -> dict[str, str]:
    """The worker's minimal environment, plus what the browser needs to start on Windows."""
    from reader.browser.print_job import _WINDOWS_ENV

    env = _child_env()
    env.update({k: os.environ[k] for k in _WINDOWS_ENV if k in os.environ})
    return env


def checked(stdout: bytes) -> Printed:
    """The print job's line as a ``Printed``; ``worker_error`` for anything malformed."""
    try:
        lines = [line for line in stdout.splitlines() if line.strip()]
        if len(lines) != 1:
            return Printed(error="worker_error")
        out = _Printed.model_validate_json(lines[0])
        counts = out.model_dump(exclude={"ok", "error", "pdf_b64"})
        if not out.ok:
            return Printed(error=out.error or "worker_error", counts=counts)
        if out.pdf_b64 is None:
            return Printed(error="worker_error", counts=counts)
        pdf = base64.b64decode(out.pdf_b64, validate=True)
        if len(pdf) > MAX_INPUT_BYTES:
            return Printed(error="too_large", counts=counts)
        if kind_of(pdf) != "pdf":
            return Printed(error="no_pdf", counts=counts)
        return Printed(pdf=pdf, counts=counts)
    except Exception:  # noqa: BLE001 - a malformed answer is never read further
        return Printed(error="worker_error")


def print_page(url: str, browser: str, direct: bool | None = None) -> Printed:
    """Open ``url`` in ``browser`` through the guard proxy and print it. ``direct``: as for a fetch job."""
    work_dir = _make_temp_dir()
    try:
        job = _with_scam_sites(_with_proxy({"kind": "print", "url": url, "browser": browser}, direct))
        # No rlimits: a browser reserves far more address space than it uses, so a memory rlimit stops it
        # from starting. The print job's own deadline and the timeout here bound it instead.
        status, stdout = _execute(_print_argv(), _print_env(), json.dumps(job).encode("utf-8"), work_dir, None,
                                  rlimits=False, timeout=JS_PRINT_JOB_TIME_S)
        if status == "timeout":
            return Printed(error="timeout")
        if status != "ok":
            return Printed(error="worker_error")
        return checked(stdout)
    except Exception:  # noqa: BLE001 - fail closed, never leak details
        return Printed(error="worker_error")
    finally:
        _remove(work_dir)
