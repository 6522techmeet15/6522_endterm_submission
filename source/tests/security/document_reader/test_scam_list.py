"""Known scam sites (#188): a link to a site on the list is rejected and never opened.

No real network and never the real list: a few made-up names under .example / .test, HTTP through
httpx.MockTransport, resolvers monkeypatched.
"""

from __future__ import annotations

import base64
import json
import threading

import httpx
import pytest
from agent_core.providers.egress import DIRECT

from reader import worker
from reader.web import link_job, typed_link
from reader.models import LinkRef
from reader.verdict import decide
from reader.links import scam_list as scamlist
from reader.documents.models import FileLink
from reader.documents.pipeline import _links
from reader.links import network_guard
from reader.links.check import link_findings, link_host, scam_findings
from reader.web.probe import fetch, probe_html
from reader.links.scam_list import ListedSite, ScamSites
from tests.security.document_reader import test_server as srv
from tests.security.document_reader.fakes import call, serve
from tests.security.document_reader.fixtures.attacks import html_page

PUBLIC_IP = "93.184.215.14"
LISTED = ["drainer.example", "claim.airdrop.test", "203.0.113.9", "xn--uniswp-fua.example"]


def _ids(findings) -> list[str]:
    return [f.id for f in findings]


@pytest.fixture
def scam_sites(monkeypatch, tmp_path):
    """A small list in use, saved where the fetch worker can read it."""
    sites = scamlist.clean(LISTED)
    path = tmp_path / scamlist.LIST_FILE
    path.write_text("".join(f"{s}\n" for s in sorted(sites)), encoding="ascii")
    loaded = ScamSites(sites, 0.0, str(path))
    monkeypatch.setattr(scamlist, "_current", loaded)
    return loaded


# ---- the list ---------------------------------------------------------------


@pytest.mark.parametrize("raw, expected", [
    ("Drainer.Example", "drainer.example"),
    ("www.drainer.example", "drainer.example"),
    ("drainer.example.", "drainer.example"),
    ("pqwnsa.example:448", "pqwnsa.example"),
    ("[2001:db8::1]", None),
    ("ad", None),
    ("chromewebdata", None),
    ("bad name.example", None),
    ("ünïcode.example", "xn--ncode-cta3g.example"),
])
def test_normalise(raw, expected):
    assert scamlist.normalise(raw) == expected


def test_clean_drops_shared_hosts_tlds_officials_and_partial_ips():
    sites = scamlist.clean(["sites.google.com", "r2.dev", "www.pages.dev", "ad", "text", "1.2.3",
                            "claim-x.pages.dev", "uniswap.org", "evil.example", "198.51.100.7"],
                           official=frozenset({"uniswap.org"}))
    assert sites == {"claim-x.pages.dev", "evil.example", "198.51.100.7"}


@pytest.mark.parametrize("bad", [{"a": 1}, ["ok.example", 3], "evil.example"])
def test_clean_refuses_what_is_not_a_list_of_names(bad):
    with pytest.raises(ValueError):
        scamlist.clean(bad)


@pytest.mark.parametrize("host, listed", [
    ("drainer.example", True),
    ("DRAINER.example.", True),
    ("www.drainer.example", True),
    ("app.drainer.example", True),  # a subdomain of a listed site
    ("claim.airdrop.test", True),
    ("x.claim.airdrop.test", True),
    ("airdrop.test", False),  # the parent of a listed site is not listed
    ("notdrainer.example", False),
    ("drainer.example.org", False),
    ("example", False),
    ("203.0.113.9", True),
    ("1.203.0.113.9", False),  # IP addresses match exactly
    ("uniswäp.example", True),  # the list holds the xn-- spelling
    ("", False),
])
def test_listed(scam_sites, host, listed):
    assert scam_sites.listed(host) is listed


def test_an_official_site_on_the_list_is_never_listed():
    """support.metamask.io redirects to support.metamask.com, and the list has held metamask.com."""
    sites = ScamSites(frozenset({"metamask.com", "metamask-claim.example"}))
    assert not sites.listed("support.metamask.com") and not sites.listed("metamask.com")
    assert sites.listed("metamask-claim.example")


def test_nothing_is_listed_without_a_copy():
    assert scamlist.EMPTY.listed("drainer.example") is False
    assert link_findings(LinkRef(url="https://drainer.example/", anchor_text=None, source="typed")) == []


# ---- links ------------------------------------------------------------------


@pytest.mark.parametrize("url", [
    "https://drainer.example/claim",
    "http://app.drainer.example",
    "https://user@drainer.example/",
    "https://203.0.113.9/",
])
def test_a_listed_site_in_any_form_is_counted(scam_sites, url):
    [scam] = scam_findings({link_host(url): {2}})
    assert (scam.id, scam.severity, scam.page, scam.step) == ("known_scam", "flag", 2, "links")
    assert scam.reason == "Page 3 links to known scam sites."  # fixed text, never the link


def _many(count: int) -> dict[str, set[int]]:
    return {f"site{i}.drainer.example" if i else "drainer.example": {i + 1} for i in range(count)}


def test_up_to_five_listed_sites_warn_on_the_first_page_and_more_block(monkeypatch):
    sites = scamlist.clean(LISTED + [f"site{i}.drainer.example" for i in range(10)])
    monkeypatch.setattr(scamlist, "_current", ScamSites(sites))
    assert [(f.severity, f.page) for f in scam_findings(_many(5))] == [("flag", 1)]
    [block] = scam_findings(_many(6))
    assert (block.severity, block.page, block.reason) == ("reject", None, "This document links to many known scam sites.")
    assert scam_findings({"shop.example": {0}}) == []
    # The same site on several pages is one site.
    assert [f.severity for f in scam_findings({"drainer.example": set(range(10))})] == ["flag"]


def test_link_findings_never_use_the_list(scam_sites):
    assert [f.id for f in link_findings(LinkRef(url="https://drainer.example/", anchor_text=None, source="pdf"))] == []


def test_unlisted_link_has_no_scam_finding(scam_sites):
    assert link_findings(LinkRef(url="https://shop.example/pay", anchor_text=None, source="typed")) == []


def test_typed_listed_link_is_never_fetched_nor_looked_up(scam_sites):
    runs, reps = [], []
    result, reputation = typed_link.check_link(
        "https://drainer.example/claim", lambda job, data: runs.append(job), lambda u: reps.append(u) or "ok",
        lambda iso: True)
    assert result.verdict == "REJECT" and _ids(result.findings) == ["known_scam"]
    assert runs == [] and reps == [] and reputation is None


def test_a_web_page_with_a_listed_link_warns(scam_sites):
    page = html_page('<a href="https://drainer.example/claim">Claim your refund</a>')
    result = decide(probe_html(page))
    assert result.verdict == "FLAG" and [(f.id, f.reason) for f in result.findings] == [
        ("known_scam", "This page links to known scam sites.")]


# ---- redirects: checked before each hop is opened -----------------------------


@pytest.fixture
def resolver(monkeypatch):
    table: dict[str, list[str]] = {}

    def fake(host: str) -> list[str]:
        if host not in table:
            raise OSError("no such host")
        return table[host]

    monkeypatch.setattr(network_guard, "_resolve", fake)
    return table


def test_redirect_to_listed_site_is_never_opened(resolver, scam_sites):
    resolver["shop.example"] = [PUBLIC_IP]
    resolver["drainer.example"] = [PUBLIC_IP]
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(302, headers={"location": "https://app.drainer.example/claim"})

    with pytest.raises(ListedSite):
        fetch("https://shop.example/pay", transport=httpx.MockTransport(handler), listed=scam_sites.listed)
    assert [r.headers["host"] for r in seen] == ["shop.example"]


def test_listed_site_through_a_proxy_is_never_requested(scam_sites):
    def handler(request):  # pragma: no cover - must not be called
        raise AssertionError("a listed site must not be requested")

    with pytest.raises(ListedSite):
        fetch("https://drainer.example/", transport=httpx.MockTransport(handler),
              proxy="socks5h://127.0.0.1:9050", listed=scam_sites.listed)


def test_fetch_worker_reports_scam(monkeypatch, scam_sites):
    def fake_fetch(url, proxy=None, listed=None):
        assert listed is not None and listed("drainer.example")
        raise ListedSite("listed")

    monkeypatch.setattr(worker, "fetch", fake_fetch)
    job = {"kind": "fetch", "url": "https://shop.example/", "allow_fetch": True, "scam_sites": scam_sites.path}
    assert worker.fetch_result(job) == {"ok": False, "error": "scam"}


def test_the_list_still_applies_when_the_proxy_is_down_and_the_user_lets_the_fetch_go_direct(monkeypatch, scam_sites):
    calls = []

    def fake_fetch(url, proxy=None, listed=None):
        calls.append(proxy)
        assert listed is not None and listed("drainer.example")
        if proxy:
            raise worker.ProxyFetchError("proxy")
        raise ListedSite("listed")

    monkeypatch.setattr(worker, "fetch", fake_fetch)
    job = {"url": "https://shop.example/", "allow_fetch": True, "scam_sites": scam_sites.path,
           "proxy": "socks5h://127.0.0.1:9050", "allow_direct": True}
    assert worker.fetch_result({"kind": "fetch", **job}) == {"ok": False, "error": "scam"}
    assert calls == ["socks5h://127.0.0.1:9050", None]


def test_fetch_worker_fails_closed_when_the_list_cannot_be_read(monkeypatch, tmp_path):
    monkeypatch.setattr(worker, "fetch", lambda *a, **k: pytest.fail("must not fetch without the list"))
    job = {"kind": "fetch", "url": "https://shop.example/", "allow_fetch": True,
           "scam_sites": str(tmp_path / "missing.txt")}
    assert worker.fetch_result(job) == {"ok": False, "error": "fetch_error"}


def _fake_execute(monkeypatch, stdout: bytes) -> list[dict]:
    jobs: list[dict] = []

    def execute(argv, env, job_bytes, cwd, on_abort=None, rlimits=True):
        jobs.append(json.loads(job_bytes))
        return "ok", stdout

    monkeypatch.setattr(link_job, "_execute", execute)
    return jobs


def test_link_job_gives_the_fetch_worker_the_list_and_rejects_its_scam_answer(monkeypatch, scam_sites):
    jobs = _fake_execute(monkeypatch, b'{"ok": false, "error": "scam"}\n')
    result = link_job._run_url_wasm({"url": "https://shop.example/"})
    assert jobs[0]["scam_sites"] == scam_sites.path
    assert result.verdict == "REJECT" and _ids(result.findings) == ["known_scam"]


def test_link_job_sends_no_list_while_none_is_loaded(monkeypatch):
    body = base64.b64encode(html_page().encode()).decode()
    jobs = _fake_execute(monkeypatch, json.dumps(
        {"ok": True, "ctype": "text/plain", "chain": ["https://shop.example/"], "body_b64": body}).encode())
    link_job._run_url_wasm({"url": "https://shop.example/"})
    assert "scam_sites" not in jobs[0]


# ---- documents: the file's links and the URLs written on its pages ----------------------


def _link(page: int, url: str) -> FileLink:
    return FileLink(page=page, url=url, box=(10, 10, 50, 20), from_text=False)


def test_a_document_with_a_listed_link_warns_on_its_page(scam_sites):
    found = _links([_link(0, "https://shop.example/"), _link(1, "https://app.drainer.example/x")], {})
    assert [(f.id, f.severity, f.page) for f in found] == [("known_scam", "flag", 1)]


def test_a_document_without_listed_links_has_no_scam_finding(scam_sites):
    assert _links([_link(0, "https://shop.example/")], {}) == []


def test_links_route_rejects_a_listed_link(scam_sites):
    runs = srv.Runs()
    with serve(srv.app(run=runs, rep=lambda u: pytest.fail("no reputation lookup"))) as port:
        status, _, raw = call(port, "POST", "/links", {"url": "https://drainer.example/claim"})
    assert status == 200 and srv.body(raw)["verdict"] == "REJECT" and runs.jobs == []


# ---- download and cache ---------------------------------------------------------


def _list_server(entries, seen: list[httpx.Request], status: int = 200, etag: str | None = '"v1"'):
    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if status != 200:
            return httpx.Response(status)
        headers = {"etag": etag} if etag else {}
        return httpx.Response(200, json=entries, headers=headers)

    return httpx.MockTransport(handler)


def _download(folder, transport, **kw):
    return scamlist.download(folder, transport=transport, egress=DIRECT,
                             min_sites=2, **kw)


def test_download_saves_and_loads(tmp_path):
    seen: list[httpx.Request] = []
    got = _download(tmp_path, _list_server(LISTED + ["sites.google.com"], seen), now=1000.0)
    assert str(seen[0].url) == scamlist.SOURCE_URL and "if-none-match" not in seen[0].headers
    assert got.listed("drainer.example") and not got.listed("sites.google.com")
    again = scamlist.load_cache(tmp_path)
    assert again.sites == got.sites and again.downloaded_at == 1000.0 and again.path == got.path


def test_unchanged_list_is_not_downloaded_again(tmp_path):
    _download(tmp_path, _list_server(LISTED, []), now=1000.0)
    seen: list[httpx.Request] = []

    def not_modified(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(304)

    got = _download(tmp_path, httpx.MockTransport(not_modified), now=2000.0)
    assert seen[0].headers["if-none-match"] == '"v1"'
    assert got.downloaded_at == 2000.0 and got.listed("drainer.example")


@pytest.mark.parametrize("entries, status", [
    (["one.example"], 200),  # too short: a cut-off download
    ({"not": "a list"}, 200),
    (LISTED, 500),
])
def test_failed_download_keeps_the_saved_copy(tmp_path, entries, status):
    _download(tmp_path, _list_server(LISTED, []), now=1000.0)
    with pytest.raises((OSError, ValueError)):
        _download(tmp_path, _list_server(entries, [], status=status), now=2000.0)
    kept = scamlist.load_cache(tmp_path)
    assert kept.downloaded_at == 1000.0 and kept.listed("drainer.example")


def test_oversized_download_is_refused(tmp_path, monkeypatch):
    monkeypatch.setattr(scamlist, "MAX_DOWNLOAD_BYTES", 50)
    with pytest.raises(OSError):
        _download(tmp_path, _list_server(LISTED * 10, []))
    assert scamlist.load_cache(tmp_path) is scamlist.EMPTY


def test_updater_uses_a_fresh_copy_without_downloading(tmp_path, monkeypatch):
    _download(tmp_path, _list_server(LISTED, []), now=scamlist.time.time())
    monkeypatch.setattr(scamlist, "_current", scamlist.EMPTY)
    monkeypatch.setattr(scamlist, "download", lambda *a, **k: pytest.fail("the copy is fresh"))
    stop = threading.Event()
    thread = scamlist.start_updater(tmp_path, stop=stop)
    stop.set()
    thread.join(5)
    assert scamlist.current().listed("drainer.example")


def test_updater_downloads_a_stale_copy_and_survives_failures(tmp_path, monkeypatch):
    monkeypatch.setattr(scamlist, "_current", scamlist.EMPTY)
    calls: list[int] = []
    stop = threading.Event()

    def failing(*a, **k):
        calls.append(1)
        stop.set()
        raise OSError("offline")

    monkeypatch.setattr(scamlist, "download", failing)
    thread = scamlist.start_updater(tmp_path, stop=stop)
    thread.join(5)
    assert calls == [1] and not thread.is_alive()
    assert scamlist.current() is scamlist.EMPTY


def test_due_in():
    assert scamlist.due_in(scamlist.EMPTY, 5.0) == 0.0
    sites = ScamSites(frozenset({"a.example"}), 100.0)
    assert scamlist.due_in(sites, 100.0 + scamlist.REFRESH_S - 10) == 10
    assert scamlist.due_in(sites, 100.0 + scamlist.REFRESH_S + 10) == 0.0
