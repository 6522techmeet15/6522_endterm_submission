"""Guarded fetch of one typed URL, and the web probe result (spec section 6 "Web pages").

No JavaScript runs. Parsing is in ``reader.web.html_core`` (standard library only, so it can
run in the WebAssembly sandbox); ``result_from_core`` applies the risk checks and caps on the
host and builds the ``ProbeResult``. ``<script>`` and ``<style>`` contents are never visible text.
"""

from __future__ import annotations

import time
import zlib
from typing import Callable
from urllib.parse import urljoin, urlsplit, urlunsplit

import httpx

from agent_core import net_log
from agent_core.providers.egress import PROXY_FAILURES, describe_route, exit_refused
from reader.limits import MAX_INPUT_BYTES
from reader.links.check import link_findings
from reader.links.network_guard import BlockedTarget, assert_proxiable, public_addresses
from reader.links.scam_list import ListedSite
from reader.models import LinkRef, ProbeResult, Span
from reader.verdict import hidden_item_has_value, hidden_item_rejects
from reader.web.html_core import parse_html
from reader.web.capped import Capped

USER_AGENT = "ETHPS-document-reader/0.1"
TIMEOUT_S = 10.0
_REDIRECTS = frozenset({301, 302, 303, 307, 308})


class FetchError(Exception):
    """The URL could not be fetched safely (scheme, status, size, time, network)."""


class ProxyFetchError(FetchError):
    """The proxy could not be reached, could not reach the site, or the site refused it (a Tor block page).
    The worker then opens nothing, or fetches directly with the user's OK (#260)."""


# ---- fetch ------------------------------------------------------------------


def _bracket(host: str) -> str:
    return f"[{host}]" if ":" in host else host


def _target(url: str) -> tuple[str, str, int | None, str, str]:
    """(scheme, ascii host, explicit port, path, query) or ``FetchError``."""
    try:
        parts = urlsplit(url)
        port = parts.port
        host = parts.hostname or ""
        if not host.isascii():
            host = host.encode("idna").decode("ascii")
    except (ValueError, UnicodeError) as exc:
        raise FetchError("bad url") from exc
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https") or not host:
        raise FetchError("unsupported url")
    return scheme, host, port, parts.path or "/", parts.query


def fetch(
    url: str,
    max_redirects: int = 3,
    max_bytes: int = MAX_INPUT_BYTES,
    *,
    transport: httpx.BaseTransport | None = None,
    proxy: str | None = None,
    listed: Callable[[str], bool] | None = None,
    gzip_ok: bool = False,
) -> tuple[str, bytes, list[str]]:
    """GET ``url``; return (media type, body, chain of every URL requested, first = ``url``).

    Every hop: scheme must be http/https, the host is resolved once and every
    address must be public (``BlockedTarget`` otherwise), and the connection goes
    to that resolved address with the original Host header and TLS SNI, so a
    second DNS answer cannot redirect it. No cookies, no proxies from the
    environment, no compression, body capped at ``max_bytes`` while streaming,
    whole fetch limited to ``TIMEOUT_S``.

    With ``proxy`` (LLM_PROXY_URL, e.g. Tor) every hop goes through it and nothing is looked
    up here: the proxy resolves the name, so neither the site nor this computer's DNS server
    sees this computer's address. Each hop's host must then pass ``assert_proxiable`` (public
    IP, or a name that looks public). A proxy failure is ``ProxyFetchError``.

    With ``listed`` (the scam list, #188) a hop whose host it lists raises ``ListedSite`` before
    anything is sent to it or looked up for it: the first URL and every redirect.

    With ``gzip_ok`` (style sheets only: some servers send gzip although identity was asked for) a
    gzip body is unpacked here, never past ``max_bytes`` of output, so a small download cannot
    expand into a large one. Any other encoding, and gzip without ``gzip_ok``, is refused.
    """
    deadline = time.monotonic() + TIMEOUT_S
    current = url.strip()
    chain: list[str] = []
    with httpx.Client(
        transport=transport,
        proxy=proxy,
        follow_redirects=False,
        timeout=TIMEOUT_S,
        trust_env=False,
        headers={"User-Agent": USER_AGENT, "Accept-Encoding": "identity"},
        event_hooks=net_log.hooks("Link check", describe_route(proxy), sync=True, bodies=False),
    ) as client:
        for _ in range(max_redirects + 1):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise FetchError("too slow")
            scheme, host, port, path, query = _target(current)
            if listed is not None and listed(host):
                raise ListedSite("listed")
            suffix = f":{port}" if port is not None else ""
            client.cookies.clear()
            if proxy:
                assert_proxiable(host)
                chain.append(current)
                request = client.build_request("GET", urlunsplit((scheme, _bracket(host) + suffix, path, query, "")))
            else:
                try:
                    addresses = public_addresses(host, timeout=remaining)
                except BlockedTarget:
                    raise
                except (OSError, UnicodeError, ValueError) as exc:
                    # error-message-ok: an internal code; the worker shows FETCH_ERROR_REASON instead
                    raise FetchError("resolve failed") from exc
                chain.append(current)
                pinned = urlunsplit((scheme, _bracket(addresses[0]) + suffix, path, query, ""))
                request = client.build_request(
                    "GET",
                    pinned,
                    headers={"Host": _bracket(host) + suffix},
                    extensions={"sni_hostname": host} if scheme == "https" else {},
                )
            try:
                response = client.send(request, stream=True)
            except PROXY_FAILURES as exc:
                if proxy:
                    raise ProxyFetchError("proxy") from exc
                raise
            try:
                if response.status_code in _REDIRECTS:
                    location = response.headers.get("location")
                    if not location:
                        raise FetchError("redirect without location")
                    current = urljoin(current, location.strip())
                    continue
                if proxy and exit_refused(response.status_code, response.headers):
                    # A Cloudflare or Vercel challenge, not the page.
                    # error-message-ok: an internal code; the page shows PRIVATE_LINK_UNREACHABLE instead
                    raise ProxyFetchError("site refuses the proxy")
                if response.status_code != 200:
                    raise FetchError("status")
                encoding = response.headers.get("content-encoding", "identity").strip().lower()
                if encoding not in ("", "identity") and not (gzip_ok and encoding == "gzip"):
                    raise FetchError("compressed body")
                if encoding == "gzip":
                    ctype, unpacked = _gunzipped(response, max_bytes, deadline)
                    return ctype, unpacked, chain
                declared = response.headers.get("content-length", "")
                if declared.isdigit() and int(declared) > max_bytes:
                    raise FetchError("too large")
                body = bytearray()
                for chunk in response.iter_bytes():  # identity only (checked above)
                    body += chunk
                    if len(body) > max_bytes:
                        raise FetchError("too large")
                    if time.monotonic() > deadline:
                        raise FetchError("too slow")
                ctype = response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
                return ctype, bytes(body), chain
            finally:
                response.close()
    raise FetchError("too many redirects")


def _gunzipped(response: httpx.Response, max_bytes: int, deadline: float) -> tuple[str, bytes]:
    """(media type, body) of a gzip response, unpacked with a hard limit on the output: each
    network chunk may only add what is left of ``max_bytes``."""
    ctype = response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    unpack = zlib.decompressobj(16 + zlib.MAX_WBITS)
    body = bytearray()
    packed = 0
    try:
        for chunk in response.iter_raw():  # still compressed: never unpacked by httpx
            packed += len(chunk)
            if packed > max_bytes:
                # error-message-ok: an internal code; the worker shows FETCH_ERROR_REASON instead
                raise FetchError("too large")
            body += unpack.decompress(chunk, max_bytes + 1 - len(body))
            if len(body) > max_bytes or unpack.unconsumed_tail:
                # error-message-ok: an internal code; the worker shows FETCH_ERROR_REASON instead
                raise FetchError("too large")
            if time.monotonic() > deadline:
                # error-message-ok: an internal code; the worker shows FETCH_ERROR_REASON instead
                raise FetchError("too slow")
        body += unpack.flush(max_bytes + 1 - len(body))
    except zlib.error as exc:
        # error-message-ok: an internal code; the worker shows FETCH_ERROR_REASON instead
        raise FetchError("bad gzip") from exc
    if len(body) > max_bytes:
        # error-message-ok: an internal code; the worker shows FETCH_ERROR_REASON instead
        raise FetchError("too large")
    return ctype, bytes(body)


OVERFLOW_REASON = "the page has more items than the reader checks"


def sheet_label(href: str) -> str:
    """A style sheet's address as shown to the user: host and file name, short."""
    parts = urlsplit(href)
    name = parts.path.rstrip("/").rsplit("/", 1)[-1]
    label = f"{parts.hostname or ''}/{'…/' if parts.path.count('/') > 1 else ''}{name}"
    return label if len(label) <= 80 else label[:79] + "…"


def result_from_core(core: dict, base_url: str | None = None, sheet_notes: dict[str, str] | None = None) -> ProbeResult:
    """Turn the parser's plain result into a ``ProbeResult``: risk checks and capping
    happen here, on the host, in the same order the items were found. ``sheet_notes``: why each
    external style sheet the host did not download was left out, by href."""
    hidden = Capped()
    for text, source in core["hidden"]:
        hidden.add((text, source), hidden_item_rejects(text, source) or hidden_item_has_value(text, source))
    links = Capped()
    for url, anchor in core["links"]:
        ref = LinkRef(url=url, anchor_text=anchor, source="web")
        links.add(ref, bool(link_findings(ref)))
    spans = []
    if core["visible"]:
        spans.append(Span(page=0, text=core["visible"], order=0))
    reasons = list(core.get("reasons", []))
    for href, read in core.get("stylesheets", []):
        if not read:
            reasons.append(f"the style sheet {sheet_label(href)} {(sheet_notes or {}).get(href, 'was not read')}")
    if core["overflow"]:
        reasons.append(OVERFLOW_REASON)
    if core["unverifiable"] and not reasons:  # an older parser: no reasons given
        reasons.append("some style rules could not be checked")
    return ProbeResult(
        spans=spans,
        truncated=hidden.truncated or links.truncated or core["overflow"],
        links=links.items,
        web_hidden=[text for text, _ in hidden.items],
        web_hidden_sources=[source for _, source in hidden.items],
        web_unverifiable=bool(reasons),
        web_unverifiable_reasons=reasons,
        web_unchecked=core.get("unchecked", ""),
        web_base_url=base_url,
    )


def probe_html(html: str, base_url: str | None = None) -> ProbeResult:
    """Split ``html`` into visible text (one span on page 0), hidden text and links."""
    return result_from_core(parse_html(html, base_url), base_url)
