"""A link the user typed: its checks, the reputation lookup, then the page itself (reader/web/link_job.py).

Only the URL a user types, and the URL it finally redirected to, are sent to the reputation service,
and only when links can be fetched (WebAssembly sandbox); links found inside a document or web page are
never sent anywhere (keeps third-party exposure minimal).
"""

from __future__ import annotations

from typing import Callable

from reader import wasm
from reader.links.reputation import reputation_finding
from reader.models import Finding, WorkerResult
from reader.verdict import verdict_of
from reader.web.link_job import typed_findings

Run = Callable[[dict, bytes | None], WorkerResult]


def merge(result: WorkerResult, extra: list[Finding]) -> WorkerResult:
    """Add host-side findings (not already present) and recompute the verdict."""
    findings = list(result.findings) + [f for f in extra if f not in result.findings]
    verdict = verdict_of(findings)
    return result.model_copy(update={"findings": findings, "verdict": verdict,
                                     "visible_text": {} if verdict == "REJECT" else result.visible_text})


def rejected(findings: list[Finding], isolation: str) -> WorkerResult:
    return WorkerResult(verdict="REJECT", findings=findings, removed={"hiddenItems": 0},
                        visible_text={}, isolation=isolation)  # type: ignore[arg-type]


def links_fetchable_default(isolation: str) -> bool:
    """Typed links are read only through the WebAssembly sandbox, at every level (issue #13)."""
    return wasm.available()


def check_link(url: str, run: Run, rep: Callable[[str], str],
               links_fetchable: Callable[[str], bool]) -> tuple[WorkerResult, str | None]:
    """(result, reputation); reputation is None when the link is rejected first or cannot be
    fetched at all."""

    def check(target: str) -> str:
        verdict = rep(target)
        return verdict if verdict in ("ok", "bad", "not_run") else "not_run"

    typed = typed_findings(url)
    isolation = "wasm"  # links always use the WebAssembly sandbox (issue #13); no isolation probe
    if any(f.severity == "reject" for f in typed):
        return rejected(typed, isolation), None
    if not links_fetchable(isolation):
        return merge(run({"kind": "url", "url": url}, None), typed), None
    verdict = check(url)  # the typed URL (and its final redirect target) only
    bad = reputation_finding(verdict)
    if bad is not None:
        return rejected(typed + [bad], isolation), verdict
    result = merge(run({"kind": "url", "url": url}, None), typed)
    if result.final_url and result.final_url != url:
        final = check(result.final_url)
        bad = reputation_finding(final)
        if bad is not None:
            return merge(result, [bad]), final
        if final == "not_run":
            verdict = "not_run"
    return result, verdict
