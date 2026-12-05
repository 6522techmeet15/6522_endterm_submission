"""Link heuristics, SSRF guard, guarded fetch and reputation (spec section 6 "Links").

No real network: resolvers are monkeypatched and HTTP goes through httpx.MockTransport.
"""

from __future__ import annotations

import json

import httpx
import pytest

import reader.links.network_guard as links
import reader.web.probe as web_probe
from reader.models import LinkRef
from reader.links.check import link_findings
from reader.links.network_guard import BlockedTarget, assert_public
from reader.links.reputation import reputation, reputation_finding
from reader.web.probe import FetchError, fetch

PUBLIC_IP = "93.184.215.14"


def _ref(url: str, anchor: str | None = None, source: str = "pdf") -> LinkRef:
    return LinkRef(url=url, anchor_text=anchor, source=source)


def _ids(findings, severity=None):
    return [f.id for f in findings if severity is None or f.severity == severity]


@pytest.fixture
def resolver(monkeypatch):
    """Map host -> list of addresses; unknown hosts fail to resolve."""
    table: dict[str, list[str]] = {}

    def fake(host: str) -> list[str]:
        if host not in table:
            raise OSError("no such host")
        return table[host]

    monkeypatch.setattr(links, "_resolve", fake)
    return table


# ---- link heuristics --------------------------------------------------------


@pytest.mark.parametrize("url", [
    "javascript:alert(1)",
    " JavaScript:void(0)",
    "java\tscript:void(0)",
    "data:text/html,hi",
    "file:///etc/passwd",
    "vbscript:msgbox",
])
def test_javascript_scheme_rejects(url):
    findings = link_findings(_ref(url))
    assert _ids(findings, "reject") == ["bad_scheme"]
    assert all("alert" not in f.reason and "passwd" not in f.reason for f in findings)


@pytest.mark.parametrize("url", ["javascript:;", "javascript:print();", "javascript:void(0)"])
def test_javascript_link_on_a_web_page_is_not_a_finding(url):
    """Menu and print buttons; a page's links are never followed."""
    assert link_findings(_ref(url, source="web")) == []
    assert _ids(link_findings(_ref(url, source="typed")), "reject") == ["bad_scheme"]


@pytest.mark.parametrize("url", ["https://192.0.2.10/pay", "https://[2001:db8::1]/", "https://2130706433/"])
def test_ip_host_flags(url):
    findings = link_findings(_ref(url))
    assert "ip_host" in _ids(findings, "flag") and not _ids(findings, "reject")


@pytest.mark.parametrize("url", ["https://xn--exmple-cua.example/", "https://exаmple.example/"])
def test_punycode_flags(url):
    assert "lookalike_host" in _ids(link_findings(_ref(url)), "flag")


@pytest.mark.parametrize("url", ["https://bit.ly/abc", "https://www.tinyurl.com/x", "https://t.co/1"])
def test_shortener_flags(url):
    assert "shortener" in _ids(link_findings(_ref(url)), "flag")


def test_anchor_mismatch_flags():
    findings = link_findings(_ref("https://evil.example", anchor="https://bank.example", source="web"))
    assert "anchor_mismatch" in _ids(findings, "flag")
    assert all("bank" not in f.reason and "evil" not in f.reason for f in findings)


@pytest.mark.parametrize("anchor", ["https://www.bank.example/login", "bank.example", "Log in", None])
def test_anchor_same_domain_or_plain_text_is_fine(anchor):
    assert link_findings(_ref("https://bank.example/login", anchor=anchor, source="web")) == []


def test_bare_domain_anchor_mismatch_flags():
    findings = link_findings(_ref("https://evil.example/x", anchor="Visit bank.example now", source="web"))
    assert "anchor_mismatch" in _ids(findings)


def test_http_is_not_flagged_on_its_own():
    assert _ids(link_findings(_ref("http://example.com/pay"))) == []


def test_userinfo_flags():
    assert "userinfo" in _ids(link_findings(_ref("https://bank.example@evil.example/")))


def test_plain_https_link_is_clean():
    assert link_findings(_ref("https://example.com/invoice/1042", source="typed")) == []


# ---- SSRF guard -------------------------------------------------------------


@pytest.mark.parametrize("address", [
    "127.0.0.1", "169.254.169.254", "::1", "10.1.2.3", "172.16.0.1", "192.168.1.1",
    "0.0.0.0", "fc00::1", "fe80::1", "::ffff:127.0.0.1",
])
def test_private_targets_blocked(resolver, address):
    resolver["internal.test"] = [address]
    with pytest.raises(BlockedTarget):
        assert_public("internal.test")


def test_any_private_address_blocks(resolver):
    resolver["mixed.test"] = [PUBLIC_IP, "10.0.0.5"]
    with pytest.raises(BlockedTarget):
        assert_public("mixed.test")


def test_public_target_allowed(resolver):
    resolver["example.com"] = [PUBLIC_IP]
    assert assert_public("example.com") is None


# ---- guarded fetch ----------------------------------------------------------


def _transport(routes: dict[str, httpx.Response], seen: list[httpx.Request]) -> httpx.MockTransport:
    """Route by the Host header (fetch connects to the resolved IP)."""

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        key = request.headers["host"] + request.url.raw_path.decode()
        return routes.get(key, httpx.Response(404))

    return httpx.MockTransport(handler)


def test_fetch_returns_body_and_pins_resolved_ip(resolver):
    resolver["example.com"] = [PUBLIC_IP]
    seen: list[httpx.Request] = []
    routes = {"example.com/a": httpx.Response(200, headers={"content-type": "text/html; charset=utf-8"},
                                              content=b"<p>hi</p>")}
    ctype, body, chain = fetch("https://example.com/a", transport=_transport(routes, seen))
    assert (ctype, body, chain) == ("text/html", b"<p>hi</p>", ["https://example.com/a"])
    req = seen[0]
    assert req.url.host == PUBLIC_IP and req.headers["host"] == "example.com"
    assert req.extensions.get("sni_hostname") == "example.com"
    assert req.headers["user-agent"] == "ETHPS-document-reader/0.1"
    assert "cookie" not in req.headers


def test_redirect_to_private_blocked(resolver):
    resolver["example.com"] = [PUBLIC_IP]
    seen: list[httpx.Request] = []
    routes = {"example.com/a": httpx.Response(302, headers={"location": "http://127.0.0.1/"})}
    with pytest.raises(BlockedTarget):
        fetch("https://example.com/a", transport=_transport(routes, seen))
    assert [r.url.host for r in seen] == [PUBLIC_IP]  # never connected to 127.0.0.1


def test_redirect_to_host_resolving_private_blocked(resolver):
    resolver["example.com"] = [PUBLIC_IP]
    resolver["rebind.test"] = ["192.168.0.10"]
    seen: list[httpx.Request] = []
    routes = {"example.com/a": httpx.Response(301, headers={"location": "https://rebind.test/x"})}
    with pytest.raises(BlockedTarget):
        fetch("https://example.com/a", transport=_transport(routes, seen))
    assert len(seen) == 1


def test_redirect_chain_recorded_and_cookies_not_sent(resolver):
    resolver["example.com"] = [PUBLIC_IP]
    resolver["example.org"] = [PUBLIC_IP]
    seen: list[httpx.Request] = []
    routes = {
        "example.com/a": httpx.Response(302, headers={"location": "/b", "set-cookie": "s=1; Path=/"}),
        "example.com/b": httpx.Response(302, headers={"location": "https://example.org/c"}),
        "example.org/c": httpx.Response(200, headers={"content-type": "application/pdf"}, content=b"%PDF"),
    }
    ctype, body, chain = fetch("https://example.com/a", transport=_transport(routes, seen))
    assert ctype == "application/pdf" and body == b"%PDF"
    assert chain == ["https://example.com/a", "https://example.com/b", "https://example.org/c"]
    assert all("cookie" not in r.headers for r in seen)


def test_too_many_redirects(resolver):
    resolver["example.com"] = [PUBLIC_IP]
    seen: list[httpx.Request] = []
    routes = {f"example.com/{i}": httpx.Response(302, headers={"location": f"/{i + 1}"}) for i in range(10)}
    with pytest.raises(FetchError):
        fetch("https://example.com/0", transport=_transport(routes, seen))
    assert len(seen) == 4  # first request + 3 redirects


@pytest.mark.parametrize("url", ["ftp://example.com/x", "file:///etc/passwd", "javascript:alert(1)"])
def test_fetch_rejects_other_schemes(resolver, url):
    seen: list[httpx.Request] = []
    with pytest.raises(FetchError):
        fetch(url, transport=_transport({}, seen))
    assert seen == []


def test_redirect_to_other_scheme_rejected(resolver):
    resolver["example.com"] = [PUBLIC_IP]
    seen: list[httpx.Request] = []
    routes = {"example.com/a": httpx.Response(302, headers={"location": "file:///etc/passwd"})}
    with pytest.raises(FetchError):
        fetch("https://example.com/a", transport=_transport(routes, seen))


def test_fetch_size_cap(resolver):
    resolver["example.com"] = [PUBLIC_IP]
    seen: list[httpx.Request] = []

    def chunks():
        for _ in range(100):
            yield b"x" * 1000

    routes = {"example.com/big": httpx.Response(200, headers={"content-type": "text/html"},
                                                content=chunks())}
    with pytest.raises(FetchError):
        fetch("https://example.com/big", max_bytes=10_000, transport=_transport(routes, seen))


def test_fetch_declared_size_over_cap(resolver):
    resolver["example.com"] = [PUBLIC_IP]
    routes = {"example.com/big": httpx.Response(200, headers={"content-type": "text/html",
                                                              "content-length": "20000"},
                                                content=b"x" * 20000)}
    with pytest.raises(FetchError):
        fetch("https://example.com/big", max_bytes=10_000, transport=_transport(routes, []))


def test_fetch_error_status(resolver):
    resolver["example.com"] = [PUBLIC_IP]
    with pytest.raises(FetchError):
        fetch("https://example.com/missing", transport=_transport({}, []))


def test_fetch_ignores_proxy_env(resolver, monkeypatch):
    monkeypatch.setenv("HTTPS_PROXY", "http://10.0.0.1:3128")
    resolver["example.com"] = [PUBLIC_IP]
    seen: list[httpx.Request] = []
    routes = {"example.com/a": httpx.Response(200, headers={"content-type": "text/html"}, content=b"ok")}
    fetch("https://example.com/a", transport=_transport(routes, seen))
    assert seen[0].url.host == PUBLIC_IP


def test_unresolvable_host_is_fetch_error(resolver):
    with pytest.raises(FetchError):
        fetch("https://nowhere.test/", transport=_transport({}, []))


# ---- reputation -------------------------------------------------------------


def test_reputation_not_run_without_key(monkeypatch):
    monkeypatch.delenv("SAFE_BROWSING_API_KEY", raising=False)

    def boom(request):  # pragma: no cover - must not be called
        raise AssertionError("no request without a key")

    assert reputation("https://example.com/", transport=httpx.MockTransport(boom)) == "not_run"
    assert reputation_finding("not_run") is None


def _safe_browsing(body: dict, seen: list[httpx.Request]) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=body)

    return httpx.MockTransport(handler)


def test_reputation_bad_rejects(monkeypatch):
    monkeypatch.setenv("SAFE_BROWSING_API_KEY", "test-key-123")
    seen: list[httpx.Request] = []
    match = {"matches": [{"threatType": "SOCIAL_ENGINEERING", "threat": {"url": "https://evil.example/"}}]}
    result = reputation("https://evil.example/", transport=_safe_browsing(match, seen))
    assert result == "bad"
    finding = reputation_finding(result)
    assert finding is not None and finding.severity == "reject" and finding.id == "bad_reputation"
    req = seen[0]
    assert req.url.host == "safebrowsing.googleapis.com"
    assert "test-key-123" not in str(req.url)  # key goes in a header, never the logged URL
    assert req.headers["x-goog-api-key"] == "test-key-123"
    sent = json.loads(req.content)
    assert sent["threatInfo"]["threatEntries"] == [{"url": "https://evil.example/"}]


def test_reputation_wrong_key_says_so_without_the_key(monkeypatch, caplog):
    # #353: Google answers a wrong key with 400 and an error body; the check must not go silently unrun.
    monkeypatch.setenv("SAFE_BROWSING_API_KEY", "test-key-123")
    transport = httpx.MockTransport(lambda request: httpx.Response(400, json={"error": {"message": "test-key-123 invalid"}}))
    with caplog.at_level("WARNING", logger="reader.reputation"):
        assert reputation("https://example.com/", transport=transport) == "not_run"
    assert "HTTP 400" in caplog.text
    assert "test-key-123" not in caplog.text and "example.com" not in caplog.text


def test_reputation_error_logs_its_class_only(monkeypatch, caplog):
    monkeypatch.setenv("SAFE_BROWSING_API_KEY", "test-key-123")

    def broken(request):
        raise ValueError("test-key-123 https://example.com/")

    with caplog.at_level("WARNING", logger="reader.reputation"):
        assert reputation("https://example.com/", transport=httpx.MockTransport(broken)) == "not_run"
    assert "ValueError" in caplog.text
    assert "test-key-123" not in caplog.text and "example.com" not in caplog.text


def test_reputation_ok(monkeypatch):
    monkeypatch.setenv("SAFE_BROWSING_API_KEY", "test-key-123")
    assert reputation("https://example.com/", transport=_safe_browsing({}, [])) == "ok"
    assert reputation_finding("ok") is None


def test_reputation_error_is_not_run(monkeypatch):
    monkeypatch.setenv("SAFE_BROWSING_API_KEY", "test-key-123")
    transport = httpx.MockTransport(lambda request: httpx.Response(500))
    assert reputation("https://example.com/", transport=transport) == "not_run"


def test_web_probe_module_exports():
    assert callable(web_probe.probe_html)


# ---- fix round 1 ------------------------------------------------------------


@pytest.mark.parametrize("url", ["mailto:billing@example.com", "tel:+15550100"])
def test_mailto_and_tel_not_flagged_insecure(url):
    assert link_findings(_ref(url)) == []


def _inet_aton(host: str) -> str | None:
    """glibc inet_aton: 1-4 parts (decimal, 0x hex, leading-0 octal); the last part fills the rest."""
    parts = host.rstrip(".").split(".")
    if not 1 <= len(parts) <= 4:
        return None
    nums = []
    for p in parts:
        try:
            if p.lower().startswith("0x"):
                nums.append(int(p, 16))
            elif p.startswith("0") and p != "0":
                nums.append(int(p, 8))
            else:
                nums.append(int(p))
        except ValueError:
            return None
    value = 0
    for n in nums[:-1]:
        value = (value << 8) | n
    value = (value << (8 * (5 - len(nums)))) | nums[-1]
    return ".".join(str((value >> s) & 255) for s in (24, 16, 8, 0))


@pytest.fixture
def glibc_resolver(monkeypatch):
    def fake(host: str) -> list[str]:
        addr = _inet_aton(host)
        if addr is None:
            raise OSError("no such host")
        return [addr]

    monkeypatch.setattr(links, "_resolve", fake)


@pytest.mark.parametrize("host", ["2130706433", "0x7f.1", "127.1"])
def test_numeric_hosts_resolve_to_loopback_and_block(glibc_resolver, host):
    assert _inet_aton(host) == "127.0.0.1"
    with pytest.raises(BlockedTarget):
        assert_public(host)
    seen: list[httpx.Request] = []
    with pytest.raises(BlockedTarget):
        fetch(f"http://{host}/", transport=_transport({}, seen))
    assert seen == []


def test_target_keeps_numeric_host():
    assert web_probe._target("http://2130706433/x?y=1") == ("http", "2130706433", None, "/x", "y=1")


@pytest.mark.parametrize("url", ["http://[fe80::1%25eth0]/", "http://[fe80::1%eth0]/"])
def test_ipv6_zone_id_blocked(url):
    seen: list[httpx.Request] = []
    with pytest.raises((BlockedTarget, FetchError)):
        fetch(url, transport=_transport({}, seen))
    assert seen == []


def test_zone_id_address_blocked_by_assert_public():
    with pytest.raises(BlockedTarget):
        assert_public("fe80::1%eth0")


def test_dns_resolution_is_bounded(monkeypatch):
    import time as _time

    def slow(host: str) -> list[str]:
        _time.sleep(3)
        return [PUBLIC_IP]

    monkeypatch.setattr(links, "_resolve", slow)
    start = _time.monotonic()
    with pytest.raises(OSError):
        links.public_addresses("slow.test", timeout=0.2)
    assert _time.monotonic() - start < 1.5


def test_deadline_checked_before_each_hop(resolver, monkeypatch):
    resolver["example.com"] = [PUBLIC_IP]
    monkeypatch.setattr(web_probe, "TIMEOUT_S", 0.0)
    seen: list[httpx.Request] = []
    with pytest.raises(FetchError):
        fetch("https://example.com/a", transport=_transport({}, seen))
    assert seen == []


# ---- gzip, for style sheets only -----------------------------------------------------------


def _gzipped(data: bytes, packed: bytes | None = None) -> httpx.Response:
    """A streamed gzip response, as fetch() gets one from the network (``packed``: raw body as sent)."""
    import gzip
    return httpx.Response(200, headers={"content-type": "text/css", "content-encoding": "gzip"},
                          stream=httpx.ByteStream(gzip.compress(data) if packed is None else packed))


def test_a_gzipped_style_sheet_is_unpacked_when_allowed(resolver):
    resolver["example.com"] = [PUBLIC_IP]
    routes = {"example.com/s.css": _gzipped(b".x{display:none}")}
    ctype, body, _ = fetch("https://example.com/s.css", transport=_transport(routes, []), gzip_ok=True)
    assert (ctype, body) == ("text/css", b".x{display:none}")


def test_gzip_is_refused_for_pages(resolver):
    resolver["example.com"] = [PUBLIC_IP]
    routes = {"example.com/p": _gzipped(b"<p>hi</p>")}
    with pytest.raises(web_probe.FetchError, match="compressed"):
        fetch("https://example.com/p", transport=_transport(routes, []))


def test_other_encodings_are_refused_even_for_style_sheets(resolver):
    resolver["example.com"] = [PUBLIC_IP]
    routes = {"example.com/s.css": httpx.Response(200, headers={"content-type": "text/css", "content-encoding": "br"},
                                                  content=b"x")}
    with pytest.raises(web_probe.FetchError, match="compressed"):
        fetch("https://example.com/s.css", transport=_transport(routes, []), gzip_ok=True)


def test_a_gzip_bomb_stops_at_the_limit(resolver):
    """10 MB of zeros packs into about 10 KB: it must stop at max_bytes of output, not unpack it all."""
    resolver["example.com"] = [PUBLIC_IP]
    routes = {"example.com/s.css": _gzipped(b"\0" * 10_000_000)}
    with pytest.raises(web_probe.FetchError, match="too large"):
        fetch("https://example.com/s.css", transport=_transport(routes, []), gzip_ok=True, max_bytes=512 * 1024)


def test_broken_gzip_is_refused(resolver):
    resolver["example.com"] = [PUBLIC_IP]
    routes = {"example.com/s.css": _gzipped(b"", packed=b"not gzip at all")}
    with pytest.raises(web_probe.FetchError, match="bad gzip"):
        fetch("https://example.com/s.css", transport=_transport(routes, []), gzip_ok=True)
