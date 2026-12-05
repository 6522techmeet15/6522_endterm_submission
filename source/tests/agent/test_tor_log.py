"""The Tor log (server_common/tor_log.py): the Tor check and one line per request, in .ethps-local/tor/."""

import json
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

from agent_core import settings
from agent_core.providers.egress import note_direct, note_sent, parse_proxy_url, tor_log
from server_common import tor_log as module


@pytest.fixture
def log_file(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[Path]:
    monkeypatch.setattr(settings, "data_dir", lambda: tmp_path)
    monkeypatch.setattr(module, "TOR_CHECK_URL", "http://check.invalid/api/ip")  # only a proxy can answer it
    before = list(tor_log.handlers)
    path = module.attach_tor_log("chat-server")
    yield path
    for handler in tor_log.handlers[len(before):]:
        handler.close()
    tor_log.handlers[:] = before


def _proxy(answer: dict) -> tuple[str, list[str], HTTPServer]:
    """A plain HTTP proxy on 127.0.0.1 that answers every request with `answer`; records the URLs asked."""
    seen: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            seen.append(self.path)
            body = json.dumps(answer).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args: object) -> None:
            pass

    httpd = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{httpd.server_port}", seen, httpd


@pytest.mark.parametrize(("is_tor", "says"), [(True, "Tor is working"), (False, "NOT Tor")])
def test_the_tor_check_asks_through_the_proxy_and_says_whether_it_is_tor(log_file: Path, is_tor: bool, says: str) -> None:
    proxy, seen, httpd = _proxy({"IsTor": is_tor, "IP": "185.220.101.1"})
    try:
        module.check_tor(parse_proxy_url(proxy))
    finally:
        httpd.shutdown()
        httpd.server_close()
    assert seen == ["http://check.invalid/api/ip"]
    text = log_file.read_text()
    assert says in text and "185.220.101.1" in text


def test_a_proxy_that_is_down_is_logged_and_never_checked_directly(log_file: Path) -> None:
    module.check_tor(parse_proxy_url("http://user:s3cret@127.0.0.1:9"))
    text = log_file.read_text()
    assert "could not be reached" in text and "s3cret" not in text


def test_without_a_proxy_the_log_says_everything_goes_directly(log_file: Path) -> None:
    module.check_tor(parse_proxy_url(""))
    assert "every request goes directly" in log_file.read_text()


def test_each_request_is_one_line_naming_its_route(log_file: Path, capsys: pytest.CaptureFixture[str]) -> None:
    note_sent("OpenRouter (openrouter.ai)", "socks5h://127.0.0.1:9050")
    note_sent("the network relay (/rpc, sepolia.example)", None)
    note_direct("OpenRouter (openrouter.ai)")
    lines = log_file.read_text().splitlines()
    assert [line.split(maxsplit=3)[3] for line in lines] == [
        "OpenRouter (openrouter.ai): through the proxy",
        "the network relay (/rpc, sepolia.example): direct (no proxy set)",
        "OpenRouter (openrouter.ai): DIRECT, the user allowed it because the proxy could not be used",
    ]
    assert "through the proxy" not in capsys.readouterr().err  # the per-request lines stay out of the terminal
