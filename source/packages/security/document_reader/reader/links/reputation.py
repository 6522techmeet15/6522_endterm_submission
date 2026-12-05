"""The optional reputation lookup of a typed link (Google Safe Browsing), on the host, never in the worker.
Only the URL a user types, and the one it finally redirected to, are ever sent."""

from __future__ import annotations

import logging
import os
from typing import Literal
from urllib.parse import urlsplit

import httpx
from agent_core import net_log
from agent_core.providers.egress import (
    PROXY_FAILURES, Egress, PrivateConnectionError, describe_route, direct_allowed, load_egress, note_direct, refused,
)

from reader.models import Finding

SAFE_BROWSING_URL = "https://safebrowsing.googleapis.com/v4/threatMatches:find"
SAFE_BROWSING_ENV = "SAFE_BROWSING_API_KEY"

log = logging.getLogger("reader.reputation")


def reputation(url: str, *, transport: httpx.BaseTransport | None = None,
               egress: Egress | None = None) -> Literal["bad", "ok", "not_run"]:
    """Google Safe Browsing v4 lookup of ``url`` alone.

    Returns ``not_run`` without a key or on any error. The key travels in a header
    (never the URL, which httpx logs) and is never logged. Goes through LLM_PROXY_URL
    when set, using the reader circuit. A proxy failure raises PrivateConnectionError unless
    the user allowed a direct retry for this link.
    """
    key = os.environ.get(SAFE_BROWSING_ENV)
    if not key:
        return "not_run"
    body = {
        "client": {"clientId": "ethps-document-reader", "clientVersion": "0.1"},
        "threatInfo": {
            "threatTypes": ["MALWARE", "SOCIAL_ENGINEERING", "UNWANTED_SOFTWARE",
                            "POTENTIALLY_HARMFUL_APPLICATION"],
            "platformTypes": ["ANY_PLATFORM"],
            "threatEntryTypes": ["URL"],
            "threatEntries": [{"url": url}],
        },
    }

    def post(proxy: str | None) -> httpx.Response:
        with httpx.Client(transport=transport, proxy=proxy, timeout=10.0, trust_env=False, follow_redirects=False,
                          event_hooks=net_log.hooks("Google Safe Browsing", describe_route(proxy), sync=True)) as client:
            return client.post(SAFE_BROWSING_URL, json=body, headers={"x-goog-api-key": key})

    try:
        proxy = (egress if egress is not None else load_egress()).proxy_for(urlsplit(SAFE_BROWSING_URL).hostname, "reader")
        try:
            response = post(proxy)
        except PROXY_FAILURES:
            if not proxy:
                raise
            if not direct_allowed():
                raise refused("the link check", proxy) from None
            note_direct("the link check")
            response = post(None)
        if response.status_code != 200:
            # The status only: the body may echo the key (#353). A wrong key gives 400 or 403.
            log.warning("link check not run: Safe Browsing answered HTTP %s (400 or 403: check %s)",
                        response.status_code, SAFE_BROWSING_ENV)
            return "not_run"
        data = response.json()
    except PrivateConnectionError:
        raise
    except Exception as exc:  # noqa: BLE001 - never surface details (they may echo the key)
        log.warning("link check not run: %s", type(exc).__name__)
        return "not_run"
    if not isinstance(data, dict):
        return "not_run"
    return "bad" if data.get("matches") else "ok"


def reputation_finding(result: str) -> Finding | None:
    if result == "bad":
        return Finding(id="bad_reputation", severity="reject", page=None, reason="This link is reported as unsafe.", step="links")
    return None
