"""Typed pages that need JavaScript (#305): detected by the WebAssembly parser, opened by the installed
browser through the guard proxy, printed to a PDF and checked by the PDF pipeline.

The guard proxy tests use real sockets on 127.0.0.1 only: a small origin server stands in for a public
site (through a fixed name table), and fake SOCKS and HTTP proxies stand in for Tor. The real-browser test
runs only with READER_TEST_BROWSER=1 and a browser installed.
"""

from __future__ import annotations

import base64
import json
import os
import socket
import socketserver
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from reader import sandbox, wasm
from reader.browser import client, find, print_job
from reader.browser.guard_proxy import GuardProxy, Upstream
from reader.documents import pipeline
from reader.links.network_guard import BlockedTarget
from reader.models import Finding, WorkerResult
from reader.web import html_core, link_job
from reader.web.js_page import needs_javascript
from tests.security.document_reader.fixtures.attacks import HTML_HIDING

URL = "https://app.example/invoice"
SHELL = ("<html><head><title>App</title></head><body><div id=root></div>"
         "<noscript>You need to enable JavaScript to run this app.</noscript>"
         "<script src=/static/app.js></script></body></html>")
ARTICLE = "<html><body><p>" + "Invoice line for the work done this month. " * 20 + "</p><script>x()</script></body></html>"


# ---- detection -----------------------------------------------------------------------------------


def test_the_parser_counts_scripts_but_not_json_ld():
    core = html_core.parse_html(
        '<script>a()</script><script type="application/ld+json">{"a":1}</script><script src=b.js></script>')
    assert core["scripts"] == 2


def test_the_parser_sees_a_noscript_asking_for_javascript():
    assert html_core.parse_html(SHELL)["noscript_js"] is True
    assert html_core.parse_html("<noscript><img src=pixel.gif></noscript><p>hi</p>")["noscript_js"] is False
    assert html_core.parse_html("<p>Turn on JavaScript</p>")["noscript_js"] is False  # only inside <noscript>


@pytest.mark.parametrize(("html", "expected"), [
    (SHELL, True),  # an app shell
    ("<html><body><p>Check out this chat</p></body></html>", True),  # a stub served to programs
    (ARTICLE, False),  # a page with its text in the HTML
    # short but complete: a few payment lines plus an unrelated (e.g. Cloudflare) script, no <noscript>
    ("<p>0xAAAA — 0.01 ETH</p><p>0xBBBB — 0.02 ETH</p><p>0xCCCC — 0.03 ETH</p><script>cf()</script>", False),
    ("<p>" + "word " * 100 + "</p><noscript>Please enable JavaScript.</noscript><script>x()</script>", True),
    ("<p>" + "word " * 100 + "</p><noscript>Please enable JavaScript.</noscript>", False),  # no scripts
    ("<p>" + "word " * 300 + "</p><noscript>Please enable JavaScript.</noscript><script>x()</script>", False),
])
def test_which_pages_need_javascript(html, expected):
    assert needs_javascript(html_core.parse_html(html)) is expected


def test_an_older_parser_answer_without_the_new_counts_is_read_safely():
    assert needs_javascript({"visible": "word " * 100}) is False
    assert needs_javascript({"visible": "word " * 100, "scripts": "9", "noscript_js": True}) is False


def test_the_sandbox_answer_must_carry_valid_counts():
    good = html_core.parse_html(SHELL)
    assert wasm.validate_output(json.dumps(good).encode(), SHELL)["scripts"] == 1
    for bad in ({**good, "scripts": -1}, {**good, "scripts": True}, {k: v for k, v in good.items() if k != "noscript_js"}):
        with pytest.raises(wasm.WasmError):
            wasm.validate_output(json.dumps(bad).encode(), SHELL)


# ---- which browser ---------------------------------------------------------------------------------


def test_mac_candidates_are_app_bundles_in_both_application_folders():
    paths = find.candidates("darwin", {"HOME": "/Users/test"})
    assert paths[0] == "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    assert "/Users/test/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" in paths


def test_windows_candidates_start_with_edge():
    paths = find.candidates("win32", {"PROGRAMFILES(X86)": r"C:\Program Files (x86)", "PROGRAMFILES": r"C:\Program Files"})
    assert paths[0].endswith("msedge.exe") and "Program Files (x86)" in paths[0]


def test_the_first_installed_browser_is_used(monkeypatch):
    wanted = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
    monkeypatch.setattr(find.os.path, "isfile", lambda p: p == wanted)
    assert find.find_browser("darwin", {"HOME": "/nowhere"}) == wanted


def test_a_named_browser_that_is_missing_means_none(tmp_path, monkeypatch):
    real = tmp_path / "browser"
    real.write_text("")
    assert find.find_browser("darwin", {find.BROWSER_ENV: str(real)}) == str(real)
    monkeypatch.setattr(find, "candidates", lambda *a: pytest.fail("a named browser is never replaced"))
    assert find.find_browser("darwin", {find.BROWSER_ENV: str(tmp_path / "missing")}) is None


# ---- the browser's command line and environment ---------------------------------------------------


def test_the_browser_keeps_its_sandbox_and_every_connection_on_the_guard_proxy():
    argv = print_job.browser_argv("/b/chrome", 4321, "/tmp/p", "/tmp/page.pdf", URL)
    assert "--no-sandbox" not in argv and not any("sandbox" in a for a in argv)
    for flag in ("--proxy-server=http://127.0.0.1:4321", "--proxy-bypass-list=<-loopback>", "--disable-quic",
                 "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1", "--user-data-dir=/tmp/p",
                 "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-extensions",
                 "--block-new-web-contents", "--print-to-pdf=/tmp/page.pdf", "--headless=new",
                 "--use-mock-keychain", "--password-store=basic"):  # never a Keychain prompt
        assert flag in argv
    assert argv[-2:] == ["--", URL]  # the page can never be read as an option


@pytest.mark.parametrize("url", [
    "javascript:alert(1)", "file:///etc/passwd", "--remote-debugging-port=9222", "https://a.example/ x",
    'https://a.example/"x', "https://a.example/\u00e9", "https://a.example/\nx", "", None, "https://a/" + "x" * 5000,
])
def test_only_plain_web_addresses_are_opened(url):
    assert print_job.safe_url(url) is False


def test_a_normal_address_is_opened():
    assert print_job.safe_url("https://app.example/i/42?a=1&b=%20#top") is True


def test_the_browser_gets_no_secrets_and_its_own_home(tmp_path):
    env = print_job.browser_env(str(tmp_path), {"PATH": "/usr/bin", "HOME": "/Users/me", "LLM_API_KEY": "secret",
                                                "READER_TOKEN": "t", "LLM_PROXY_URL": "socks5h://127.0.0.1:9050"})
    assert env["PATH"] == "/usr/bin"
    assert env["HOME"] == env["TMPDIR"] == env["LOCALAPPDATA"] == str(tmp_path)
    assert not {"LLM_API_KEY", "READER_TOKEN", "LLM_PROXY_URL"} & env.keys()


def test_a_bad_job_opens_nothing(tmp_path, monkeypatch):
    monkeypatch.setattr(print_job.subprocess, "Popen", lambda *a, **k: pytest.fail("no browser for a bad job"))
    browser = tmp_path / "browser"
    browser.write_text("")
    for job in ({"kind": "print", "url": "javascript:x", "browser": str(browser)},
                {"kind": "print", "url": URL, "browser": str(tmp_path / "missing")},
                {"kind": "fetch", "url": URL, "browser": str(browser)}):
        assert print_job.run_print(job) == {"ok": False, "error": "browser_error"}
    unusable_proxy = {"kind": "print", "url": URL, "browser": str(browser), "proxy": "socks5://127.0.0.1:9050"}
    assert print_job.run_print(unusable_proxy) == {"ok": False, "error": "private_connection"}


def test_test_hooks_are_ignored_outside_tests(monkeypatch):
    monkeypatch.delenv("READER_TEST_HOOKS", raising=False)
    assert print_job._test_hooks({"debug_hosts": {"a.test": "127.0.0.1"}, "debug_http_ports": [8080]}) == {}


# ---- the guard proxy -------------------------------------------------------------------------------


class _Origin(BaseHTTPRequestHandler):
    seen: list[tuple[str, dict[str, str]]]

    def do_GET(self) -> None:
        self.seen.append((self.path, {k.lower(): v for k, v in self.headers.items()}))
        body = b"hello from the origin"
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args) -> None:
        pass


@pytest.fixture
def origin():
    seen: list = []
    handler = type("Origin", (_Origin,), {"seen": seen})
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield server.server_address[1], seen
    server.shutdown()
    server.server_close()


def _table(**names: str):
    def resolve(host: str, timeout: float = 0.0) -> list[str]:
        if host not in names:
            raise BlockedTarget("not in the table")
        return [names[host]]
    return resolve


@pytest.fixture
def guard():
    started: list[GuardProxy] = []

    def make(**kw) -> tuple[GuardProxy, int]:
        kw.setdefault("deadline", time.monotonic() + 20)
        proxy = GuardProxy(**kw)
        started.append(proxy)
        return proxy, proxy.start()
    yield make
    for proxy in started:
        proxy.stop()


def _ask(port: int, request: bytes, read_all: bool = True) -> bytes:
    with socket.create_connection(("127.0.0.1", port), timeout=5) as sock:
        sock.sendall(request)
        data = b""
        while True:
            try:
                chunk = sock.recv(65536)
            except socket.timeout:
                break
            if not chunk:
                break
            data += chunk
            if not read_all and b"\r\n\r\n" in data:
                break
        return data


def _status(answer: bytes) -> int:
    return int(answer.split(b" ", 2)[1])


def test_plain_http_reaches_a_public_site_without_proxy_headers(guard, origin):
    port, seen = origin
    proxy, gport = guard(resolve=_table(**{"site.test": "127.0.0.1"}), http_ports=frozenset({port}))
    answer = _ask(gport, f"GET http://site.test:{port}/page?q=1 HTTP/1.1\r\nHost: site.test:{port}\r\n"
                         "Proxy-Connection: keep-alive\r\nProxy-Authorization: Basic eDp5\r\nAccept: */*\r\n\r\n".encode())
    assert _status(answer) == 200 and answer.endswith(b"hello from the origin")
    path, headers = seen[0]
    assert path == "/page?q=1"
    assert "proxy-connection" not in headers and "proxy-authorization" not in headers
    assert headers["connection"] == "close" and headers["accept"] == "*/*"


def test_https_is_tunnelled_to_the_address_that_was_checked(guard, origin):
    port, seen = origin
    proxy, gport = guard(resolve=_table(**{"site.test": "127.0.0.1"}), tls_ports=frozenset({port}))
    with socket.create_connection(("127.0.0.1", gport), timeout=5) as sock:
        sock.sendall(f"CONNECT site.test:{port} HTTP/1.1\r\nHost: site.test:{port}\r\n\r\n".encode())
        assert sock.recv(1024).startswith(b"HTTP/1.1 200")
        sock.sendall(b"GET /inside HTTP/1.1\r\nHost: site.test\r\nConnection: close\r\n\r\n")
        data = b""
        while chunk := sock.recv(65536):
            data += chunk
    assert data.endswith(b"hello from the origin") and seen[0][0] == "/inside"


@pytest.mark.parametrize("host", ["127.0.0.1", "localhost", "[::1]", "10.0.0.1", "169.254.169.254", "192.168.1.1",
                                  "[::ffff:127.0.0.1]", "0.0.0.0"])
def test_this_computer_and_the_local_network_are_never_reached(guard, origin, host):
    port, seen = origin
    proxy, gport = guard(http_ports=frozenset({port}), tls_ports=frozenset({port, 443}))
    for request in (f"CONNECT {host}:443 HTTP/1.1\r\n\r\n", f"GET http://{host}:{port}/leak HTTP/1.1\r\n\r\n"):
        assert _status(_ask(gport, request.encode())) == 403
    assert seen == [] and proxy.stats.as_dict()["blocked_private"] == 2


@pytest.mark.parametrize("request_line", [
    "CONNECT site.test:22 HTTP/1.1",  # ssh
    "CONNECT site.test:8545 HTTP/1.1",  # a local chain's port, on a public name
    "GET http://site.test:8000/ HTTP/1.1",
])
def test_other_ports_are_refused(guard, request_line):
    proxy, gport = guard(resolve=_table(**{"site.test": "127.0.0.1"}))
    assert _status(_ask(gport, (request_line + "\r\n\r\n").encode())) == 403
    assert proxy.stats.as_dict()["blocked_other"] == 1


@pytest.mark.parametrize("raw", [
    b"GARBAGE\r\n\r\n", b"GET /relative HTTP/1.1\r\n\r\n", b"GET ftp://site.test/ HTTP/1.1\r\n\r\n",
    b"CONNECT site.test HTTP/1.1\r\n\r\n", b"CONNECT bad host:443 HTTP/1.1\r\n\r\n",
    b"GET http://site.test/ HTTP/2\r\n\r\n", b"GET http://site.test/ HTTP/1.1\r\nX: " + b"a" * 20000,
])
def test_malformed_requests_are_refused(guard, raw):
    proxy, gport = guard(resolve=_table(**{"site.test": "127.0.0.1"}))
    assert _status(_ask(gport, raw)) == 400


def test_a_scam_site_is_never_looked_up_or_contacted(guard):
    looked_up: list[str] = []

    def resolve(host: str, timeout: float = 0.0) -> list[str]:
        looked_up.append(host)
        return ["127.0.0.1"]
    proxy, gport = guard(resolve=resolve, listed=lambda host: host == "drainer.test")
    assert _status(_ask(gport, b"CONNECT drainer.test:443 HTTP/1.1\r\n\r\n")) == 403
    assert looked_up == [] and proxy.stats.as_dict()["blocked_scam"] == 1


def test_too_many_connections_are_refused(guard, origin):
    port, _ = origin
    proxy, gport = guard(resolve=_table(**{"site.test": "127.0.0.1"}), http_ports=frozenset({port}), max_connections=1)
    request = f"GET http://site.test:{port}/ HTTP/1.1\r\n\r\n".encode()
    assert _status(_ask(gport, request)) == 200
    assert _status(_ask(gport, request)) == 503
    assert proxy.stats.as_dict()["over_cap"] == 1


def test_the_byte_cap_ends_the_transfer(guard, origin):
    port, _ = origin
    proxy, gport = guard(resolve=_table(**{"site.test": "127.0.0.1"}), http_ports=frozenset({port}), max_bytes=60)
    answer = _ask(gport, f"GET http://site.test:{port}/ HTTP/1.1\r\n\r\n".encode())
    assert b"hello from the origin" not in answer and proxy.stats.as_dict()["over_cap"] >= 1


def test_nothing_is_reached_after_the_deadline(guard, origin):
    port, seen = origin
    proxy, gport = guard(resolve=_table(**{"site.test": "127.0.0.1"}), http_ports=frozenset({port}),
                         deadline=time.monotonic() - 1)
    time.sleep(0.5)
    try:
        _ask(gport, f"GET http://site.test:{port}/ HTTP/1.1\r\n\r\n".encode())
    except OSError:
        pass
    assert seen == []


# ---- the guard proxy in front of Tor ---------------------------------------------------------------


class _FakeSocks(socketserver.BaseRequestHandler):
    """A socks5h proxy: records the user name and the target as given, then answers and echoes."""

    seen: list[dict]

    def handle(self) -> None:
        sock = self.request
        record: dict = {}
        _, n = sock.recv(2)
        methods = sock.recv(n)
        if 2 in methods:
            sock.sendall(b"\x05\x02")
            sock.recv(1)
            user = sock.recv(sock.recv(1)[0])
            sock.recv(sock.recv(1)[0])
            record["user"] = user.decode()
            sock.sendall(b"\x01\x00")
        else:
            sock.sendall(b"\x05\x00")
        head = sock.recv(4)
        if head[3] == 3:
            record["name"] = sock.recv(sock.recv(1)[0]).decode()
        else:
            record["address"] = sock.recv(4 if head[3] == 1 else 16)
        record["port"] = int.from_bytes(sock.recv(2), "big")
        self.seen.append(record)
        sock.sendall(b"\x05\x00\x00\x01\x00\x00\x00\x00\x00\x00")
        sock.sendall(sock.recv(1024))


@pytest.fixture
def fake_socks():
    seen: list[dict] = []
    server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), type("Socks", (_FakeSocks,), {"seen": seen}))
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield server.server_address[1], seen
    server.shutdown()
    server.server_close()


def _never(host: str, timeout: float = 0.0) -> list[str]:
    pytest.fail(f"nothing may be looked up here when a proxy is set (asked for {host})")


def test_through_tor_the_name_goes_to_the_proxy_and_nothing_is_looked_up(guard, fake_socks):
    port, seen = fake_socks
    proxy, gport = guard(upstream=f"socks5h://ethps-reader:ethps@127.0.0.1:{port}", resolve=_never)
    with socket.create_connection(("127.0.0.1", gport), timeout=5) as sock:
        sock.sendall(b"CONNECT app.example:443 HTTP/1.1\r\n\r\n")
        assert sock.recv(1024).startswith(b"HTTP/1.1 200")
        sock.sendall(b"ping")
        assert sock.recv(1024) == b"ping"
    assert seen == [{"user": "ethps-reader", "name": "app.example", "port": 443}]


@pytest.mark.parametrize("host", ["localhost", "127.0.0.1", "10.1.2.3", "printer.local", "intranet", "0x7f000001"])
def test_through_tor_a_local_target_is_refused_before_the_proxy_is_asked(guard, fake_socks, host):
    port, seen = fake_socks
    proxy, gport = guard(upstream=f"socks5h://127.0.0.1:{port}", resolve=_never)
    assert _status(_ask(gport, f"CONNECT {host}:443 HTTP/1.1\r\n\r\n".encode())) == 403
    assert seen == []


def _closed_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def test_when_tor_is_down_nothing_goes_directly_without_the_users_ok(guard):
    proxy, gport = guard(upstream=f"socks5h://127.0.0.1:{_closed_port()}", resolve=_never)
    assert _status(_ask(gport, b"CONNECT app.example:443 HTTP/1.1\r\n\r\n")) == 502
    assert proxy.stats.as_dict()["proxy_down"] == 1


def test_when_tor_is_down_the_user_may_allow_a_direct_connection(guard, origin):
    port, seen = origin
    proxy, gport = guard(upstream=f"socks5h://127.0.0.1:{_closed_port()}", allow_direct=True,
                         resolve=_table(**{"site.test": "127.0.0.1"}), http_ports=frozenset({port}))
    assert _status(_ask(gport, f"GET http://site.test:{port}/ HTTP/1.1\r\n\r\n".encode())) == 200
    assert len(seen) == 1


def test_an_http_proxy_gets_a_connect_with_its_login():
    got: list[bytes] = []

    def serve(listener: socket.socket) -> None:
        conn, _ = listener.accept()
        data = b""
        while b"\r\n\r\n" not in data:
            data += conn.recv(1024)
        got.append(data)
        conn.sendall(b"HTTP/1.1 403 Forbidden\r\n\r\n")
        conn.close()

    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    threading.Thread(target=serve, args=(listener,), daemon=True).start()
    proxy = GuardProxy(deadline=time.monotonic() + 10, upstream=f"http://me:pw@127.0.0.1:{listener.getsockname()[1]}",
                       resolve=_never)
    gport = proxy.start()
    try:
        assert _status(_ask(gport, b"CONNECT app.example:443 HTTP/1.1\r\n\r\n")) == 502  # the proxy said no
    finally:
        proxy.stop()
        listener.close()
    assert got[0].startswith(b"CONNECT app.example:443 HTTP/1.1\r\n")
    assert b"Proxy-Authorization: Basic " + base64.b64encode(b"me:pw") in got[0]


def test_an_unsupported_proxy_is_refused():
    with pytest.raises(ValueError):
        Upstream.from_url("socks4://127.0.0.1:9050")


# ---- checking the print job's answer ---------------------------------------------------------------

PDF = b"%PDF-1.7\n%fake\n"


def _line(**fields) -> bytes:
    return json.dumps(fields).encode() + b"\n"


def test_a_good_answer_gives_the_pdf_and_the_counts():
    out = client.checked(_line(ok=True, pdf_b64=base64.b64encode(PDF).decode(), blocked_private=2))
    assert out.pdf == PDF and out.error is None and out.counts["blocked_private"] == 2


@pytest.mark.parametrize(("stdout", "error"), [
    (_line(ok=True, pdf_b64=base64.b64encode(b"<html>not a pdf").decode()), "no_pdf"),
    (_line(ok=True), "worker_error"),
    (_line(ok=True, pdf_b64="%%%not base64"), "worker_error"),
    (_line(ok=True, pdf_b64=base64.b64encode(PDF).decode(), extra="field"), "worker_error"),
    (_line(ok=True, pdf_b64=base64.b64encode(PDF).decode(), blocked_private=-1), "worker_error"),
    (_line(ok=False, error="timeout"), "timeout"),
    (_line(ok=False, error="something the job made up"), "worker_error"),
    (_line(ok=False, error="timeout") * 2, "worker_error"),
    (b"", "worker_error"),
    (b"not json\n", "worker_error"),
])
def test_anything_else_from_the_print_job_is_an_error(stdout, error):
    out = client.checked(stdout)
    assert out.pdf is None and out.error == error


def test_the_print_job_runs_without_rlimits_and_gets_the_proxy(monkeypatch):
    calls: list = []

    def execute(argv, env, job_bytes, cwd, on_abort=None, rlimits=True, timeout=0):
        calls.append((argv, env, json.loads(job_bytes), rlimits, timeout))
        return "ok", _line(ok=True, pdf_b64=base64.b64encode(PDF).decode())
    monkeypatch.setattr(client, "_execute", execute)
    monkeypatch.setenv("LLM_PROXY_URL", "socks5h://127.0.0.1:9050")
    monkeypatch.setenv("LLM_API_KEY", "secret")
    assert client.print_page(URL, "/b/chrome", direct=False).pdf == PDF
    argv, env, job, rlimits, timeout = calls[0]
    assert argv[-2:] == ["-m", "reader.browser.print_job"] and rlimits is False and timeout > 25
    assert job["kind"] == "print" and job["url"] == URL and job["browser"] == "/b/chrome"
    assert job["proxy"].startswith("socks5h://") and "allow_direct" not in job
    assert "LLM_API_KEY" not in env


@pytest.mark.parametrize(("status", "error"), [("timeout", "timeout"), ("error", "worker_error"), ("oversize", "worker_error")])
def test_a_print_job_that_fails_gives_a_fixed_error(monkeypatch, status, error):
    monkeypatch.setattr(client, "_execute", lambda *a, **k: (status, b""))
    assert client.print_page(URL, "/b/chrome").error == error


# ---- in the link check -----------------------------------------------------------------------------


def _fetched(body: str) -> bytes:
    return _line(ok=True, ctype="text/html", chain=[URL], body_b64=base64.b64encode(body.encode()).decode())


@pytest.fixture
def page(monkeypatch):
    """The link check with a canned download, the parser in this process and the JavaScript path on.
    Returns a function that sets the page and gives what the browser and PDF steps were asked."""
    asked: dict[str, list] = {"print": [], "pdf": []}
    monkeypatch.setattr(link_job, "javascript_pages_on", lambda: True)
    monkeypatch.setattr(sandbox.wasm, "parse_html", html_core.parse_html)
    monkeypatch.setattr(sandbox, "detect_level", lambda: "bwrap")
    monkeypatch.setattr(find, "find_browser", lambda: "/b/chrome")
    monkeypatch.setattr(client, "print_page", lambda url, browser: asked["print"].append((url, browser))
                        or client.Printed(pdf=PDF, counts={"blocked_private": 0, "blocked_scam": 0}))

    def checked_pdf(data: bytes) -> WorkerResult:
        asked["pdf"].append(data)
        return WorkerResult(verdict="PASS", findings=[], removed={"hiddenItems": 0},
                            visible_text={0: "Invoice 77 built by JavaScript"}, isolation="bwrap")
    monkeypatch.setattr(pipeline, "check_pdf", checked_pdf)

    def set_page(html: str) -> dict[str, list]:
        monkeypatch.setattr(link_job, "_execute", lambda *a, **k: ("ok", _fetched(html)))
        return asked
    return set_page


def test_a_javascript_page_is_printed_and_checked_as_a_pdf(page):
    asked = page(SHELL)
    result = link_job._run_url_wasm({"url": URL})
    assert asked["print"] == [(URL, "/b/chrome")] and asked["pdf"] == [PDF]
    assert result.verdict == "PASS" and result.visible_text == {0: "Invoice 77 built by JavaScript"}


def test_a_page_with_its_text_in_the_html_is_never_opened_in_a_browser(page):
    asked = page(ARTICLE)
    assert link_job._run_url_wasm({"url": URL}).verdict == "PASS"
    assert asked["print"] == [] and asked["pdf"] == []


def test_a_page_the_parser_rejects_is_never_opened(page):
    asked = page(HTML_HIDING["inline_display_none"]())
    assert link_job._run_url_wasm({"url": URL}).verdict == "REJECT"
    assert asked["print"] == []


def test_the_setting_turns_it_off(page, monkeypatch):
    asked = page(SHELL)
    monkeypatch.setattr(link_job, "javascript_pages_on", lambda: False)
    link_job._run_url_wasm({"url": URL})
    assert asked["print"] == []


def test_without_the_locked_box_the_page_keeps_a_warning_and_no_browser_starts(page, monkeypatch):
    asked = page(SHELL)
    monkeypatch.setattr(sandbox, "detect_level", lambda: "subprocess")
    result = link_job._run_url_wasm({"url": URL})
    assert asked["print"] == [] and result.verdict == "FLAG"
    assert link_job.JS_NEEDS_BOX_REASON in [f.reason for f in result.findings]


def test_without_a_browser_the_page_keeps_a_warning(page, monkeypatch):
    page(SHELL)
    monkeypatch.setattr(find, "find_browser", lambda: None)
    result = link_job._run_url_wasm({"url": URL})
    assert result.verdict == "FLAG" and link_job.JS_NO_BROWSER_REASON in [f.reason for f in result.findings]


def test_a_page_that_does_not_load_keeps_a_warning(page, monkeypatch):
    asked = page(SHELL)
    monkeypatch.setattr(client, "print_page", lambda url, browser: client.Printed(error="timeout"))
    result = link_job._run_url_wasm({"url": URL})
    assert asked["pdf"] == [] and result.verdict == "FLAG"
    assert link_job.JS_NOT_LOADED_REASON in [f.reason for f in result.findings]


def test_a_broken_private_connection_opens_nothing(page, monkeypatch):
    page(SHELL)
    monkeypatch.setattr(client, "print_page", lambda url, browser: client.Printed(error="private_connection"))
    result = link_job._run_url_wasm({"url": URL})
    assert result.verdict == "REJECT" and [f.id for f in result.findings] == ["private_connection"]


def test_a_page_that_reached_for_this_computer_or_a_scam_site_is_flagged(page, monkeypatch):
    page(SHELL)
    monkeypatch.setattr(client, "print_page", lambda url, browser: client.Printed(
        pdf=PDF, counts={"blocked_private": 3, "blocked_scam": 1}))
    result = link_job._run_url_wasm({"url": URL})
    assert result.verdict == "FLAG"
    assert {"javascript_reached_local", "javascript_reached_scam_site"} <= {f.id for f in result.findings}


def test_a_rejected_pdf_stays_rejected_with_no_text(page, monkeypatch):
    page(SHELL)
    monkeypatch.setattr(pipeline, "check_pdf", lambda data: WorkerResult(
        verdict="REJECT", findings=[Finding(id="injection", severity="reject", page=0, reason="r")],
        removed={"hiddenItems": 0}, visible_text={}, isolation="bwrap"))
    result = link_job._run_url_wasm({"url": URL})
    assert result.verdict == "REJECT" and result.visible_text == {}


def test_the_links_own_findings_are_kept(page):
    page(SHELL)
    result = link_job._run_url_wasm({"url": "http://app.example/invoice"})  # http alone is not flagged
    assert "insecure_link" not in {f.id for f in result.findings}


# ---- a real browser (opt-in: READER_TEST_BROWSER=1) -----------------------------------------------

_BROWSER = find.find_browser()
needs_browser = pytest.mark.skipif(
    os.environ.get("READER_TEST_BROWSER") != "1" or _BROWSER is None,
    reason="set READER_TEST_BROWSER=1 with Chrome, Edge, Chromium or Brave installed",
)
_PACKAGE = Path(__file__).resolve().parents[3] / "packages" / "security" / "document_reader"


class _JsSite(BaseHTTPRequestHandler):
    """A page whose text exists only once its script runs; the script also tries to reach this computer."""

    seen: list[str]
    leak_port: int

    def do_GET(self) -> None:
        self.seen.append(self.path)
        if self.path == "/":
            body = (
                "<html><body><div id=root></div><script>"
                "document.getElementById('root').textContent = 'Invoice 77 built by JavaScript';"
                f"fetch('http://127.0.0.1:{self.leak_port}/leak').catch(() => {{}});"
                "</script></body></html>"
            ).encode()
        else:
            body = b"nothing here"
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args) -> None:
        pass


@needs_browser
def test_a_real_browser_prints_the_page_and_never_reaches_this_computer():
    seen: list[str] = []
    server = ThreadingHTTPServer(("127.0.0.1", 0), type("Site", (_JsSite,), {"seen": seen, "leak_port": 0}))
    port = server.server_address[1]
    server.RequestHandlerClass.leak_port = port
    threading.Thread(target=server.serve_forever, daemon=True).start()
    job = {"kind": "print", "url": f"http://site.test:{port}/", "browser": _BROWSER,
           "debug_hosts": {"site.test": "127.0.0.1"}, "debug_http_ports": [port]}
    env = {**client._print_env(), "READER_TEST_HOOKS": "1"}
    try:
        proc = subprocess.run([sys.executable, "-s", "-P", "-m", "reader.browser.print_job"], input=json.dumps(job).encode(),
                              capture_output=True, env=env, cwd=_PACKAGE, timeout=60)
    finally:
        server.shutdown()
        server.server_close()
    out = client.checked(proc.stdout)
    assert out.pdf is not None, out
    import pypdfium2

    text = "".join(page.get_textpage().get_text_range() for page in pypdfium2.PdfDocument(out.pdf))
    assert "Invoice 77 built by JavaScript" in text
    assert seen and "/leak" not in seen  # the script's request to this computer never arrived
