"""Debug mode (app.debug) only: the Tor log, `.ethps-local/tor/<server>.log`, to check that LLM_PROXY_URL works.

At start, one Tor check: through the proxy only (never directly), check.torproject.org says whether the
request came out of Tor and which address the sites see. Then one line per request that could use the
proxy (agent_core/providers/egress.py: note_sent, note_direct): what it was, its host, and whether it
went through the proxy or directly. No prompt, reply, key, link the user typed or value.
"""

from __future__ import annotations

import logging
import logging.handlers
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

import httpx

from agent_core import net_log, settings
from agent_core.providers.egress import PROXY_FAILURES, USER_AGENT, Egress, Purpose, tor_log

TOR_CHECK_URL = "https://check.torproject.org/api/ip"


class UtcFormatter(logging.Formatter):
    """UTC times, like the zkAPI client's own log, so the logs can be read side by side."""

    def formatTime(self, record: logging.LogRecord, datefmt: str | None = None) -> str:
        return time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(record.created)) + f".{int(record.msecs):03d}Z"


def attach_tor_log(server: str) -> Path:
    """Write the Tor log lines of this server to .ethps-local/tor/<server>.log (~2 MB, gitignored)."""
    path = settings.data_dir() / ".ethps-local" / "tor" / f"{server}.log"
    path.parent.mkdir(parents=True, exist_ok=True)
    handler = logging.handlers.RotatingFileHandler(path, maxBytes=1_000_000, backupCount=1, encoding="utf-8")
    handler.setFormatter(UtcFormatter("%(asctime)s %(levelname)-7s %(message)s"))
    tor_log.addHandler(handler)
    tor_log.setLevel(logging.INFO)
    path.chmod(0o600)
    return path


def check_tor(egress: Egress, transport: httpx.BaseTransport | None = None, purpose: Purpose = "model") -> None:
    """Log whether the proxy is Tor. Only through the proxy: a failure is logged, never retried directly.
    Asked on `purpose`'s own circuit (#259), so the exit it reports is the one that traffic uses."""
    if not egress.proxy_url:
        tor_log.warning("Tor check: LLM_PROXY_URL is not set (or cannot be used), so every request goes directly")
        return
    proxy = egress.proxy_for(urlsplit(TOR_CHECK_URL).hostname, purpose)
    tor_log.info("Tor check: %s", f"{purpose} traffic has its own Tor circuit" if proxy != egress.proxy_url
                 else "no separate circuits (the proxy takes no SOCKS user name, or could not be asked)")
    try:
        with httpx.Client(proxy=proxy, transport=transport, trust_env=False, timeout=60,
                          headers={"User-Agent": USER_AGENT},
                          event_hooks=net_log.hooks("Tor check", egress.describe(), sync=True)) as client:  # fmt: skip
            data = client.get(TOR_CHECK_URL).json()
    except PROXY_FAILURES as error:
        tor_log.warning("Tor check: the proxy (%s) could not be reached (%s); nothing is sent until it answers, unless the user allows it",
                        egress.describe(), type(error).__name__)  # fmt: skip
        return
    except Exception as error:  # noqa: BLE001 - the log names only the type (the text may hold the proxy's password)
        tor_log.warning("Tor check: could not finish (%s)", type(error).__name__)
        return
    seen = data.get("IP") if isinstance(data, dict) else None
    net_log.tor_check = {"route": egress.describe(), "is_tor": isinstance(data, dict) and data.get("IsTor") is True, "exit_ip": seen}
    if isinstance(data, dict) and data.get("IsTor") is True:
        tor_log.info("Tor check: Tor is working (%s); %s traffic leaves through the exit address %s, not yours",
                     egress.describe(), purpose, seen)  # fmt: skip
    else:
        tor_log.warning("Tor check: the proxy works but is NOT Tor (%s); sites see %s", egress.describe(), seen)


def start_tor_log(server: str, egress: Egress, purpose: Purpose = "model") -> Path:
    """Attach the log and run the Tor check in the background (it can take a while over Tor), on the
    circuit of the server's main traffic: the model for the chat server, links for the document reader."""
    path = attach_tor_log(server)
    tor_log.info("%s started; route for hosted traffic: %s", server, egress.describe())
    threading.Thread(target=check_tor, args=(egress, None, purpose), daemon=True).start()
    return path
