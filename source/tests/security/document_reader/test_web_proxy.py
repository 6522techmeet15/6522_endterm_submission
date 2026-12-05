"""Links through LLM_PROXY_URL (Tor): no lookup on this computer, no private targets, no direct retry.

Fake proxies on 127.0.0.1 stand in for Tor: an HTTP proxy that answers from a table of pages, and a
SOCKS5 proxy that records whether it was given a name (socks5h) or an address looked up here.
"""

from __future__ import annotations

import ipaddress
import json
import socket
import socketserver
import struct
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from agent_core.providers.egress import PROXY_ENV, parse_proxy_url

from reader import worker
from reader.web import link_job
from reader.web import probe
from reader.links.network_guard import BlockedTarget, assert_proxiable
from reader.links.reputation import reputation
from reader.web.probe import ProxyFetchError, fetch

PAGE = b"<html><body><p>Invoice 42 is due on Friday.</p></body></html>"


# ---- fakes ------------------------------------------------------------------


class _PageProxy(BaseHTTPRequestHandler):
    """An HTTP proxy that records each request line and answers from ``pages`` (absolute URL ->
    (status, headers, body)); anything else is 404. CONNECT (HTTPS) is refused."""

    seen: list[str]
    pages: dict[str, tuple[int, dict[str, str], bytes]]

    def _answer(self) -> None:
        self.seen.append(f"{self.command} {self.path}")
        status, headers, body = self.pages.get(self.path, (404, {}, b""))
        if self.command == "CONNECT":
            status, headers, body = 502, {}, b""
        self.send_response(status)
        for name, value in {"Content-Type": "text/html", **headers}.items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = do_CONNECT = _answer

    def log_message(self, *args) -> None:
        pass


@pytest.fixture
def page_proxy():
    seen: list[str] = []
    pages: dict[str, tuple[int, dict[str, str], bytes]] = {}
    handler = type("Handler", (_PageProxy,), {"seen": seen, "pages": pages})
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_address[1]}", seen, pages
    server.shutdown()


class _Socks5(socketserver.BaseRequestHandler):
    """Records (address type, destination); 3 = a name the proxy looks up. Then serves PAGE."""

    seen: list[tuple[int, str]]

    def handle(self) -> None:
        conn: socket.socket = self.request
        conn.settimeout(2)
        _version, methods = conn.recv(2)
        conn.recv(methods)
        conn.sendall(bytes([5, 0]))
        _, _command, _, address_type = conn.recv(4)
        if address_type == 3:
            destination = conn.recv(conn.recv(1)[0]).decode()
        elif address_type == 1:
            destination = socket.inet_ntoa(conn.recv(4))
        else:
            destination = conn.recv(16).hex()
        port = struct.unpack(">H", conn.recv(2))[0]
        self.seen.append((address_type, f"{destination}:{port}"))
        conn.sendall(bytes([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
        request = b""
        try:
            while b"\r\n\r\n" not in request:
                chunk = conn.recv(4096)
                if not chunk:
                    return
                request += chunk
        except TimeoutError:
            return
        conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n"
                     + f"Content-Length: {len(PAGE)}\r\n\r\n".encode() + PAGE)


@pytest.fixture
def socks_proxy():
    seen: list[tuple[int, str]] = []
    handler = type("Handler", (_Socks5,), {"seen": seen})
    server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"socks5h://127.0.0.1:{server.server_address[1]}", seen
    server.shutdown()
    server.server_close()


@pytest.fixture
def lookups(monkeypatch):
    """Every name this computer looks up (IP literals, such as the proxy's own 127.0.0.1, pass)."""
    names: list[str] = []
    real = socket.getaddrinfo

    def recording(host, *args, **kwargs):
        try:
            ipaddress.ip_address(host.decode() if isinstance(host, bytes) else host)
        except ValueError:
            names.append(host)
            raise socket.gaierror("lookups are not allowed in this test")
        return real(host, *args, **kwargs)

    monkeypatch.setattr(socket, "getaddrinfo", recording)
    return names


def _closed_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# ---- which names may go to a proxy ------------------------------------------


@pytest.mark.parametrize("host", [
    "localhost", "LOCALHOST.", "app.localhost", "nas.local", "router.lan", "db.internal",
    "fritz.box.home.arpa", "printer", "127.1", "0x7f000001", "2130706433", "10.1.2.3",
    "192.168.1.1", "169.254.169.254", "::1", "[::1]", "fd00::1", "::ffff:127.0.0.1",
    "0.0.0.0", "a..b", "duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion",
])
def test_local_names_and_private_addresses_never_go_to_the_proxy(host):
    with pytest.raises(BlockedTarget):
        assert_proxiable(host)


@pytest.mark.parametrize("host", ["example.com", "news.example.co.uk", "93.184.216.34",
                                  "2606:2800:220:1:248:1893:25c8:1946", "xn--bcher-kva.example"])
def test_public_names_and_addresses_may_go_to_the_proxy(host):
    assert_proxiable(host)


# ---- fetch through the proxy --------------------------------------------------


def test_a_link_goes_through_the_proxy_and_nothing_is_looked_up_here(page_proxy, lookups):
    proxy, seen, pages = page_proxy
    pages["http://news.example.com/invoice?id=42"] = (200, {}, PAGE)
    ctype, body, chain = fetch("http://news.example.com/invoice?id=42#top", proxy=proxy)
    assert (ctype, body, chain) == ("text/html", PAGE, ["http://news.example.com/invoice?id=42#top"])
    assert seen == ["GET http://news.example.com/invoice?id=42"]
    assert lookups == []


def test_socks5h_hands_the_name_to_the_proxy(socks_proxy, lookups):
    proxy, seen = socks_proxy
    assert fetch("http://news.example.com/", proxy=proxy)[1] == PAGE
    assert seen == [(3, "news.example.com:80")]  # 3: a name, looked up by the proxy (Tor's exit)
    assert lookups == []


def test_https_through_the_proxy_hands_over_the_name_too(page_proxy, lookups):
    proxy, seen, _ = page_proxy
    with pytest.raises(ProxyFetchError):  # the fake refuses CONNECT
        fetch("https://news.example.com/", proxy=proxy)
    assert seen == ["CONNECT news.example.com:443"]
    assert lookups == []


@pytest.mark.parametrize("location", ["http://127.0.0.1:8001/documents", "http://localhost/",
                                      "http://169.254.169.254/latest/meta-data/", "http://nas.local/",
                                      "http://[::1]/", "http://2130706433/"])
def test_a_redirect_to_this_computer_or_a_local_network_is_refused(page_proxy, location):
    proxy, seen, pages = page_proxy
    pages["http://news.example.com/"] = (302, {"Location": location}, b"")
    with pytest.raises(BlockedTarget):
        fetch("http://news.example.com/", proxy=proxy)
    assert seen == ["GET http://news.example.com/"]  # the redirect target was never requested


def test_a_redirect_to_another_public_site_goes_through_the_proxy_as_well(page_proxy, lookups):
    proxy, seen, pages = page_proxy
    pages["http://short.example/x"] = (301, {"Location": "http://news.example.com/a"}, b"")
    pages["http://news.example.com/a"] = (200, {}, PAGE)
    assert fetch("http://short.example/x", proxy=proxy)[2] == ["http://short.example/x", "http://news.example.com/a"]
    assert seen == ["GET http://short.example/x", "GET http://news.example.com/a"]
    assert lookups == []


def test_a_private_link_is_refused_before_the_proxy_is_asked(page_proxy):
    proxy, seen, _ = page_proxy
    with pytest.raises(BlockedTarget):
        fetch("http://192.168.1.1/admin", proxy=proxy)
    assert seen == []


def test_proxy_down_fails_and_never_falls_back_to_a_direct_fetch(monkeypatch):
    def direct(*_args, **_kwargs):
        raise AssertionError("a direct lookup was attempted")

    monkeypatch.setattr(probe, "public_addresses", direct)
    for scheme in ("http", "socks5h"):
        with pytest.raises(ProxyFetchError):
            fetch("http://news.example.com/", proxy=f"{scheme}://127.0.0.1:{_closed_port()}")


def test_without_a_proxy_the_link_is_looked_up_and_checked_here_as_before(monkeypatch):
    monkeypatch.setattr(probe, "public_addresses", lambda host, timeout: ["10.0.0.5"] if host == "x.example" else [])
    called = []
    monkeypatch.setattr(probe, "assert_proxiable", called.append)
    with pytest.raises(Exception):  # noqa: B017 - 10.0.0.5 is not reachable; only the route matters
        fetch("http://x.example/", proxy=None)
    assert called == []


# ---- the worker gets the proxy in its job ------------------------------------


def test_the_worker_uses_the_jobs_proxy(page_proxy):
    proxy, seen, pages = page_proxy
    pages["http://news.example.com/"] = (200, {}, PAGE)
    out = worker.fetch_result({"kind": "fetch", "url": "http://news.example.com/", "allow_fetch": True, "proxy": proxy})
    assert out["ok"] is True and seen == ["GET http://news.example.com/"]


@pytest.fixture
def direct(monkeypatch):
    """Every host a direct fetch tries (it then fails: offline)."""
    tried: list[str] = []

    def offline(host, timeout=None):
        tried.append(host)
        raise OSError("offline")

    monkeypatch.setattr(probe, "public_addresses", offline)
    return tried


@pytest.mark.parametrize("proxy", ["down", "socks5://127.0.0.1:9050", "ftp://x", 9050])
def test_a_proxy_that_is_down_or_unusable_means_nothing_is_opened(direct, proxy):
    """#260: never a silent switch to the user's own address."""
    if proxy == "down":
        proxy = f"http://127.0.0.1:{_closed_port()}"
    job = {"url": "http://news.example.com/", "allow_fetch": True, "proxy": proxy}
    assert worker.fetch_result({"kind": "fetch", **job}) == {"ok": False, "error": "private_connection"}
    assert direct == []


def test_with_the_users_ok_a_proxy_that_is_down_means_a_direct_fetch(direct):
    job = {"url": "http://news.example.com/", "allow_fetch": True,
           "proxy": f"http://127.0.0.1:{_closed_port()}", "allow_direct": True}
    assert worker.fetch_result({"kind": "fetch", **job}) == {"ok": False, "error": "fetch_error"}
    assert direct == ["news.example.com"]


def test_the_host_puts_the_proxy_into_the_job_only_when_it_is_set(monkeypatch):
    job = {"kind": "fetch", "url": "http://a.example/"}
    monkeypatch.delenv(PROXY_ENV, raising=False)
    assert link_job._with_proxy(job) == job
    monkeypatch.setenv(PROXY_ENV, " socks5h://127.0.0.1:9050 ")
    assert link_job._with_proxy(job) == {**job, "proxy": "socks5h://127.0.0.1:9050"}


def test_the_users_ok_travels_in_the_job_only_for_that_request(monkeypatch):
    from agent_core.providers.egress import allow_direct

    job = {"kind": "fetch", "url": "http://a.example/"}
    monkeypatch.setenv(PROXY_ENV, "socks5h://127.0.0.1:9050")
    with allow_direct(True):
        assert link_job._with_proxy(job)["allow_direct"] is True
    assert "allow_direct" not in link_job._with_proxy(job)


def test_links_get_the_readers_own_tor_circuit(monkeypatch):
    """#259: a proxy that takes SOCKS user names gets the reader's, so links leave Tor apart from the
    model's and the wallet's traffic. An unusable value is still passed on as it is."""
    from agent_core.providers import egress

    monkeypatch.setattr(egress, "accepts_user_names", lambda host, port: True)
    job = {"kind": "fetch", "url": "http://a.example/"}
    monkeypatch.setenv(PROXY_ENV, "socks5h://127.0.0.1:9050")
    assert link_job._with_proxy(job)["proxy"] == "socks5h://ethps-reader:ethps@127.0.0.1:9050"
    monkeypatch.setenv(PROXY_ENV, "socks5://127.0.0.1:9050")
    assert link_job._with_proxy(job)["proxy"] == "socks5://127.0.0.1:9050"


def test_the_fetch_worker_reports_only_known_errors():
    for error in (b"something else", b"proxy"):
        with pytest.raises(ValueError):
            link_job._parse_fetch(b'{"ok": false, "error": "' + error + b'"}\n')
    assert link_job._parse_fetch(b'{"ok": false, "error": "blocked"}\n') == "blocked"


def test_a_typed_link_reaches_the_proxy_from_the_real_worker_process(page_proxy, monkeypatch):
    """End to end on the host: the worker process has a minimal environment, so the proxy must
    travel in its job. The page is then parsed in the WebAssembly sandbox when it is installed;
    either way the download went through the proxy."""
    proxy, seen, pages = page_proxy
    pages["http://news.example.com/"] = (200, {}, PAGE)
    monkeypatch.setenv(PROXY_ENV, proxy)
    result = link_job._run_url_wasm({"kind": "url", "url": "http://news.example.com/"})
    assert seen == ["GET http://news.example.com/"]
    assert "proxy_error" not in [f.id for f in result.findings]


def test_the_real_worker_process_opens_nothing_when_the_proxy_is_down(monkeypatch):
    monkeypatch.setenv(PROXY_ENV, f"http://127.0.0.1:{_closed_port()}")
    result = link_job._run_url_wasm({"kind": "url", "url": "http://nothing.invalid/"})
    assert [f.id for f in result.findings] == ["private_connection"]


def test_the_real_worker_process_fetches_directly_with_the_users_ok(monkeypatch):
    from agent_core.providers.egress import allow_direct

    monkeypatch.setenv(PROXY_ENV, f"http://127.0.0.1:{_closed_port()}")
    with allow_direct(True):
        result = link_job._run_url_wasm({"kind": "url", "url": "http://nothing.invalid/"})  # never resolves
    assert [f.id for f in result.findings] == ["fetch_error"]


# ---- the link check (Google Safe Browsing) -----------------------------------


def test_the_link_check_goes_through_the_proxy_and_never_directly(page_proxy, monkeypatch, lookups):
    from agent_core.providers.egress import PrivateConnectionError

    proxy, seen, _ = page_proxy
    monkeypatch.setenv("SAFE_BROWSING_API_KEY", "test-key-not-real")
    with pytest.raises(PrivateConnectionError):  # CONNECT refused: nothing is sent directly (#260)
        reputation("https://news.example.com/", egress=parse_proxy_url(proxy))
    assert seen == ["CONNECT safebrowsing.googleapis.com:443"]
    assert lookups == []


def test_the_link_check_goes_directly_only_with_the_users_ok(page_proxy, monkeypatch, lookups):
    from agent_core.providers.egress import allow_direct

    proxy, _, _ = page_proxy
    monkeypatch.setenv("SAFE_BROWSING_API_KEY", "test-key-not-real")
    with allow_direct(True):
        assert reputation("https://news.example.com/", egress=parse_proxy_url(proxy)) == "not_run"
    assert lookups == ["safebrowsing.googleapis.com"]  # the direct try


def test_the_link_check_reads_the_setting_when_not_given(page_proxy, monkeypatch, lookups):
    from agent_core.providers.egress import PrivateConnectionError

    proxy, seen, _ = page_proxy
    monkeypatch.setenv("SAFE_BROWSING_API_KEY", "test-key-not-real")
    monkeypatch.setenv(PROXY_ENV, proxy)
    with pytest.raises(PrivateConnectionError):
        reputation("https://news.example.com/")
    assert seen == ["CONNECT safebrowsing.googleapis.com:443"]


# ---- start-up --------------------------------------------------------------


@pytest.mark.parametrize("value", ["socks5://user:s3cret@127.0.0.1:9050", "ftp://user:s3cret@proxy:21"])
def test_an_unusable_proxy_stops_the_reader_at_start_and_is_never_shown(value, monkeypatch):
    """#260: a typo never means "open links directly". The message names the setting, never its password."""
    from agent_core.providers.egress import EgressConfigError, check_setting

    monkeypatch.setenv(PROXY_ENV, value)
    with pytest.raises(EgressConfigError) as info:
        check_setting()
    assert PROXY_ENV in str(info.value) and "s3cret" not in str(info.value)


def test_the_job_never_carries_the_proxy_when_unset_so_direct_behaviour_is_unchanged(monkeypatch):
    monkeypatch.delenv(PROXY_ENV, raising=False)
    assert "proxy" not in json.loads(json.dumps(link_job._with_proxy({"kind": "fetch"})))


# ---- a site that refuses Tor (Medium: Cloudflare; CoinDesk: Vercel; found testing over real Tor)

@pytest.mark.parametrize(("status", "headers"), [
    (403, {"cf-mitigated": "challenge"}),
    (429, {"Server": "Vercel"}),
])
def test_a_site_that_refuses_the_proxy_opens_nothing_and_says_so(page_proxy, direct, status, headers):
    proxy, _seen, pages = page_proxy
    pages["http://news.example.com/"] = (status, headers, b"<title>Just a moment...</title>")
    with pytest.raises(ProxyFetchError):
        fetch("http://news.example.com/", proxy=proxy)
    job = {"url": "http://news.example.com/", "allow_fetch": True, "proxy": proxy}
    assert worker.fetch_result({"kind": "fetch", **job}) == {"ok": False, "error": "private_connection"}
    assert direct == []  # never opened from this computer's address without the user's OK


def test_a_sites_own_error_page_is_not_a_refusal(page_proxy):
    proxy, _seen, pages = page_proxy
    pages["http://news.example.com/"] = (403, {}, b"<title>Forbidden</title>")
    with pytest.raises(probe.FetchError) as info:
        fetch("http://news.example.com/", proxy=proxy)
    assert not isinstance(info.value, ProxyFetchError)
