"""Known scam sites: ScamSniffer's public list of crypto phishing sites (#188).

A link to a site on the list is rejected and never opened: the typed link before anything else (no
reputation lookup, no fetch), every redirect before it is followed (``reader.web.probe.fetch``), and
links found inside a document or page (those are never opened anyway).

The list is downloaded whole (about 2.6 MB compressed), never one site at a time, so nobody learns
which links the user checks. It goes through LLM_PROXY_URL when that is set, at most once a day (the
list changes once a day; this public copy is 7 days behind ScamSniffer's own), and is kept in
``.ethps-local/scam-sites/`` so the reader starts without network. The list is GPL-3.0 data: it is
downloaded, never committed. With no copy yet (first start offline) this check does not run; the
other link checks still do.

A site matches when the link's host is on the list or is a subdomain of a listed site. Entries that
would block a whole hosting service or a top-level domain (``sites.google.com``, ``r2.dev``, ``ad``)
are ignored: see ``SHARED_HOSTS``.
"""

from __future__ import annotations

import json
import logging
import os
import re
import tempfile
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from agent_core import net_log, settings
from agent_core.providers.egress import Egress, describe_route, load_egress

log = logging.getLogger(__name__)

SOURCE_URL = "https://raw.githubusercontent.com/scamsniffer/scam-database/main/blacklist/domains.json"
CACHE_DIR = settings.DATA_DIR / ".ethps-local" / "scam-sites"
LIST_FILE = "domains.txt"  # one site per line, already normalised; the fetch worker reads it too
META_FILE = "meta.json"

REFRESH_S = 24 * 3600  # the list changes once a day
RETRY_S = 3600  # after a failed download
TIMEOUT_S = 60.0
MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024  # after decompression; the list is about 9 MB
MIN_SITES = 10_000  # fewer means a broken or cut-off download: keep the copy we have

#: Sites people share for unrelated pages. A list entry equal to one of these is ignored: listing
#: it would reject every page there (the list has had ``sites.google.com``, ``r2.dev`` and
#: ``cf-ipfs.com``). Entries below them (``claim-x.pages.dev``) still count. Extend freely.
SHARED_HOSTS = frozenset({
    "sites.google.com", "docs.google.com", "google.com", "github.com", "github.io", "gitbook.io",
    "medium.com", "notion.site", "x.com", "twitter.com", "t.me", "linktr.ee",
    "pages.dev", "workers.dev", "r2.dev", "vercel.app", "netlify.app", "web.app", "firebaseapp.com",
    "webflow.io", "godaddysites.com", "wixsite.com", "onrender.com", "herokuapp.com", "replit.app",
    "azurewebsites.net", "blogspot.com", "on-fleek.app", "fleek.co", "ipfs.io", "dweb.link",
    "cf-ipfs.com", "cloudflare-ipfs.com", "4everland.app", "surge.sh", "glitch.me",
})

_HOST = re.compile(r"[a-z0-9_-]+(?:\.[a-z0-9_-]+)+")
_PORT = re.compile(r":\d{1,5}$")


class ListedSite(Exception):
    """The link (or a redirect) goes to a site on the scam list; it was not opened."""


def normalise(host: str) -> str | None:
    """``host`` as the list stores it (lower case, ASCII, no ``www.``, port or trailing dot), or None
    when it is not a name with at least two labels."""
    host = _PORT.sub("", host.strip().strip("[]").lower()).rstrip(".")
    if not host.isascii():
        try:
            host = host.encode("idna").decode("ascii")
        except UnicodeError:
            return None
    if host.startswith("www."):
        host = host[4:]
    return host if _HOST.fullmatch(host) else None


def _numeric(host: str) -> bool:
    return all(label.isdigit() for label in host.split("."))


@dataclass(frozen=True)
class ScamSites:
    """One copy of the list. ``path`` is the file it was read from (the fetch worker reads it)."""

    sites: frozenset[str]
    downloaded_at: float | None = None
    path: str | None = None

    def __len__(self) -> int:
        return len(self.sites)

    def listed(self, host: str) -> bool:
        """True when ``host`` or one of its parent domains is on the list (an IP address: exactly). An official
        site (links/check.py KNOWN_SITES) and its subdomains never are, whatever the saved copy holds."""
        from reader.links.check import _is_official  # check imports this module

        if not self.sites:
            return False
        name = normalise(host)
        if name is None or _is_official(name):
            return False
        if _numeric(name):
            return name in self.sites
        labels = name.split(".")
        return any(".".join(labels[i:]) in self.sites for i in range(len(labels) - 1))


EMPTY = ScamSites(frozenset())
_current = EMPTY
_lock = threading.Lock()


def current() -> ScamSites:
    """The copy in use (``EMPTY`` until one is loaded: then nothing is listed)."""
    return _current


def use(sites: ScamSites) -> None:
    """Make ``sites`` the copy in use (the updater; tests)."""
    global _current
    with _lock:
        _current = sites


def clean(entries: object, official: frozenset[str] = frozenset()) -> frozenset[str]:
    """The usable sites of a downloaded list; ``ValueError`` when it is not a list of names."""
    if not isinstance(entries, list) or not all(isinstance(e, str) for e in entries):
        # error-message-ok: internal; the updater logs it and keeps the copy it has
        raise ValueError("not a list of names")
    sites = set()
    for entry in entries:
        name = normalise(entry)
        if name is None or name in SHARED_HOSTS or name in official:
            continue
        if _numeric(name) and name.count(".") != 3:
            continue
        sites.add(name)
    return frozenset(sites)


def read_list_file(path: str | os.PathLike[str]) -> frozenset[str]:
    """The sites in a list file this module wrote (``OSError`` when it cannot be read)."""
    with open(path, encoding="ascii") as fh:
        return frozenset(line for line in fh.read().split("\n") if line)


def load_cache(folder: Path = CACHE_DIR) -> ScamSites:
    """The saved copy, or ``EMPTY`` when there is none or it cannot be read."""
    path = folder / LIST_FILE
    try:
        sites = read_list_file(path)
        meta = json.loads((folder / META_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return EMPTY
    downloaded = meta.get("downloaded_at") if isinstance(meta, dict) else None
    return ScamSites(sites, float(downloaded) if isinstance(downloaded, (int, float)) else None, str(path))


def _etag(folder: Path) -> str | None:
    try:
        meta = json.loads((folder / META_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    etag = meta.get("etag") if isinstance(meta, dict) else None
    return etag if isinstance(etag, str) and etag.isascii() and len(etag) < 200 else None


def _write_atomic(path: Path, text: str) -> None:
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=path.name, suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="ascii", newline="\n") as fh:
            fh.write(text)
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def _save(folder: Path, sites: frozenset[str], etag: str | None, now: float) -> ScamSites:
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / LIST_FILE
    _write_atomic(path, "".join(f"{site}\n" for site in sorted(sites)))
    meta = {"source": SOURCE_URL, "etag": etag, "downloaded_at": now, "sites": len(sites)}
    _write_atomic(folder / META_FILE, json.dumps(meta, indent=1) + "\n")
    return ScamSites(sites, now, str(path))


def _touch(folder: Path, now: float) -> ScamSites:
    """The list did not change (304): the saved copy counts as downloaded ``now``."""
    meta_path = folder / META_FILE
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    meta["downloaded_at"] = now
    _write_atomic(meta_path, json.dumps(meta, indent=1) + "\n")
    return load_cache(folder)


def download(folder: Path = CACHE_DIR, *, transport: httpx.BaseTransport | None = None,
             egress: Egress | None = None, now: float | None = None,
             official: frozenset[str] = frozenset(), min_sites: int = MIN_SITES) -> ScamSites:
    """Download the list (through LLM_PROXY_URL when set), save it and return it. Asks only for a
    changed list (ETag). Raises on any failure; the saved copy is then left as it was."""
    now = time.time() if now is None else now
    proxy = (egress if egress is not None else load_egress()).proxy_for(urlsplit(SOURCE_URL).hostname, "reader")
    have = load_cache(folder)
    etag = _etag(folder) if have.sites else None
    headers = {"Accept-Encoding": "gzip", "User-Agent": "ETHPS-document-reader/0.1"}
    if etag:
        headers["If-None-Match"] = etag
    with httpx.Client(transport=transport, proxy=proxy, timeout=TIMEOUT_S, trust_env=False, follow_redirects=False,
                      event_hooks=net_log.hooks("Scam site list", describe_route(proxy), sync=True, bodies=False)) as client:
        with client.stream("GET", SOURCE_URL, headers=headers) as response:
            if response.status_code == 304 and have.sites:
                return _touch(folder, now)
            if response.status_code != 200:
                # error-message-ok: internal; the updater logs it and keeps the copy it has
                raise OSError(f"scam list download answered {response.status_code}")
            body = bytearray()
            for chunk in response.iter_bytes():  # decompressed
                body += chunk
                if len(body) > MAX_DOWNLOAD_BYTES:
                    # error-message-ok: internal; the updater logs it and keeps the copy it has
                    raise OSError("scam list download is too large")
            new_etag = response.headers.get("etag")
    sites = clean(json.loads(bytes(body)), official)
    if len(sites) < min_sites:
        # error-message-ok: internal; the updater logs it and keeps the copy it has
        raise ValueError("scam list download is too short")
    return _save(folder, sites, new_etag if new_etag and new_etag.isascii() else None, now)


def due_in(sites: ScamSites, now: float) -> float:
    """Seconds until the copy should be downloaded again (0: now)."""
    if sites.downloaded_at is None:
        return 0.0
    return max(0.0, sites.downloaded_at + REFRESH_S - now)


def describe(sites: ScamSites) -> str:
    """One line for the reader's start-up output."""
    if not sites.sites:
        return "not downloaded yet; it downloads in the background"
    when = time.strftime("%Y-%m-%d", time.localtime(sites.downloaded_at)) if sites.downloaded_at else "unknown"
    return f"{len(sites):,} sites (downloaded {when})"


def start_updater(folder: Path = CACHE_DIR, official: frozenset[str] = frozenset(),
                  stop: threading.Event | None = None) -> threading.Thread:
    """Load the saved copy now, then keep it fresh in a daemon thread: download when it is a day old
    (at start too), retry an hour after a failure. Failures are logged and never stop the reader."""
    use(load_cache(folder))
    stop = stop or threading.Event()

    def loop() -> None:
        while not stop.is_set():
            wait = due_in(current(), time.time())
            if wait > 0:
                stop.wait(wait)
                continue
            try:
                use(download(folder, official=official))
                log.info("Scam site list updated: %s", describe(current()))
                continue
            except Exception as exc:  # noqa: BLE001 - keep the copy we have; try again later
                # The type only: never a proxy address or server text.
                log.warning("Scam site list not updated (%s); trying again in an hour.", type(exc).__name__)
            stop.wait(RETRY_S)

    thread = threading.Thread(target=loop, name="scam-list", daemon=True)
    thread.start()
    return thread
