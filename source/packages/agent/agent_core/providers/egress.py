"""Where traffic to a hosted model leaves this machine: directly, or through a proxy the user chose.

LLM_PROXY_URL names the proxy (empty: direct). The hosted model's company then sees the proxy's
internet address, not the user's. Models on this machine (127.0.0.1, localhost, ::1) never use it.
The document reader uses the same setting for the links it opens and its link check
(packages/security/document_reader: reader/web/probe.py, reader/web/links.py).

Only this setting decides the route: clients are built with trust_env=False, so HTTPS_PROXY,
ALL_PROXY and similar variables in the shell are ignored and cannot change it without notice.

What a proxy does not hide: the API key still tells the model's company which account sent each
request, and the proxy's operator sees the user's address and where they connect (not the content,
which is HTTPS).

The proxy never fails silently (#260). A value that cannot be used stops the chat server and the document
reader at start (``check_setting``). When the proxy cannot be used, nothing is sent: the request fails with
``PrivateConnectionError``, and the page tells the user in plain words and offers to send that one request
directly. Only a request carrying that consent (``allow_direct``, set from the user's click in the page) is
ever sent without the proxy, and it is logged (``note_direct``). /health reports whether the proxy answers
(``private_connection``).

Separate Tor circuits (#259): with one proxy setting, every request would leave Tor through the same exit,
so the model company, the Ethereum node and the sites the document reader opens would all see one address
at the same moments, and anyone holding two of their logs could match the chat to the wallet. Tor keeps
streams with different SOCKS user names on different circuits (IsolateSOCKSAuth, on by default), so each
kind of traffic (``Purpose``) gets its own user name on a socks5h proxy. Different circuits usually, not
always, leave through different exits.
"""

from __future__ import annotations

import logging
import os
import secrets
import socket
import threading
import time
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Literal
from urllib.parse import SplitResult, urlsplit, urlunsplit

import httpx

log = logging.getLogger(__name__)

#: One line per request that could use the proxy, and the Tor check: only the debug-mode file in
#: .ethps-local/tor/ (server_common/tor_log.py), never the terminal.
tor_log = logging.getLogger("ethps.tor")
tor_log.propagate = False
tor_log.addHandler(logging.NullHandler())

PROXY_ENV = "LLM_PROXY_URL"

#: socks5h: the proxy looks up the model's address. Plain socks5 is refused: this machine would look
#: it up itself, which tells the user's network (and its DNS server) where they connect.
ALLOWED_SCHEMES = ("http", "https", "socks5h")

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

Route = Literal["direct", "proxy"]

#: Kinds of traffic that each get their own Tor circuit: the hosted model (and the Tor check of the chat
#: server), the Ethereum node behind the /rpc relay, the assistant's Etherscan lookups (/explorer), and the
#: document reader's links, link checks and lists.
Purpose = Literal["model", "rpc", "light", "explorer", "reader"]

#: Tor accepts any user name and password; only the pair matters, so the password is fixed and not secret.
SOCKS_PASSWORD = "ethps"

#: How long asking a SOCKS proxy whether it takes user names may wait.
PROBE_TIMEOUT_S = 3.0

_user_names: dict[tuple[str, int], bool] = {}  # (host, port) -> does the SOCKS proxy take user names
_user_names_lock = threading.Lock()

#: Errors that mean the proxy could not be reached (or could not reach the site): nothing was sent.
PROXY_FAILURES = (httpx.ProxyError, httpx.ConnectError, httpx.ConnectTimeout)

_went_direct = False

#: The user's consent, for the request being handled, to send it without the proxy when the proxy cannot be
#: used. Set only from a click in the page (allow_direct); never from the model, a document or a link.
_direct_ok: ContextVar[bool] = ContextVar("direct_ok", default=False)
#: Whether the request being handled did go directly (with that consent).
_direct_used: ContextVar[bool] = ContextVar("direct_used", default=False)

#: How long /health reuses its answer to "does the proxy answer?" (the page asks every few seconds).
STATUS_CACHE_S = 5.0
_status: tuple[float, str, bool] | None = None  # (when, proxy URL, answered)
#: The last request through the proxy failed (it answers, but Tor may have no working circuit), and none has
#: gone through it since: /health says "down" although the proxy's port answers.
_proxy_failed = False

PrivateReason = Literal["down", "unreachable"]


class PrivateConnectionError(Exception):
    """The proxy could not be used and the user did not allow a direct connection, so nothing was sent.
    `reason`: "down" (the proxy does not answer: Tor is not running) or "unreachable" (it answers, but could
    not reach the site). The message is for logs; the page words it for the user."""

    def __init__(self, what: str, reason: PrivateReason):
        self.what = what
        self.reason = reason
        super().__init__(f"{what}: not sent, the proxy {'does not answer' if reason == 'down' else 'could not reach it'}")

#: The User-Agent every model request carries: the same for every user and machine. Libraries send
#: their own name and version otherwise ("python-httpx/0.28.1", "AsyncAnthropic/Python 2.9.0").
USER_AGENT = "ethps-agent"

#: Headers that describe this machine. The anthropic SDK sends X-Stainless-OS, -Arch, -Runtime,
#: -Runtime-Version and more; any header with this prefix is removed, including ones a later SDK adds.
_MACHINE_HEADER_PREFIX = "x-stainless-"


async def scrub_request_headers(request) -> None:
    """Request hook for httpx and httpx2 (the anthropic SDK's copy): runs on every request just
    before it is sent. Removes headers that describe this machine and sets one fixed User-Agent."""
    for name in [n for n in request.headers if n.lower().startswith(_MACHINE_HEADER_PREFIX)]:
        del request.headers[name]
    request.headers["User-Agent"] = USER_AGENT


class EgressConfigError(ValueError):
    """LLM_PROXY_URL is set but cannot be used. The message never repeats the value (it may hold a
    password)."""


@dataclass(frozen=True)
class Egress:
    """The route for hosted-model traffic. `proxy_url` is None for direct."""

    proxy_url: str | None = None

    @property
    def route(self) -> Route:
        return "proxy" if self.proxy_url else "direct"

    def describe(self) -> str:
        """For logs and /health: the scheme, host and port, never a user name or password."""
        if not self.proxy_url:
            return "direct"
        parts = urlsplit(self.proxy_url)
        host = f"[{parts.hostname}]" if parts.hostname and ":" in parts.hostname else parts.hostname
        port = f":{parts.port}" if parts.port else ""
        return f"through proxy {parts.scheme}://{host}{port}"

    def proxy_for(self, host: str | None, purpose: Purpose | None = None) -> str | None:
        """The proxy to use for a request to `host`: none for this machine, else the setting, with
        `purpose`'s own SOCKS user name when the proxy takes one (``isolated``)."""
        if is_loopback(host) or not self.proxy_url:
            return None
        return isolated(self.proxy_url, purpose) if purpose else self.proxy_url


DIRECT = Egress()


def describe_route(proxy: str | None) -> str:
    """For the debug network log: "direct" or the proxy's scheme, host and port (never a password)."""
    return Egress(proxy_url=proxy).describe() if proxy else "direct"


def is_loopback(host: str | None) -> bool:
    return (host or "").strip("[]").lower() in LOOPBACK_HOSTS


def accepts_user_names(host: str, port: int) -> bool | None:
    """Does the SOCKS5 proxy at host:port take a user name and password? Tor does (any pair); some
    proxies (``ssh -D``) take none, and offering them only a user name would make every request fail.
    Asked with the SOCKS greeting alone (nothing goes through the proxy), once per proxy. None when the
    proxy cannot be reached: not remembered, so the next call asks again."""
    with _user_names_lock:
        if (host, port) in _user_names:
            return _user_names[(host, port)]
    try:
        with socket.create_connection((host, port), timeout=PROBE_TIMEOUT_S) as sock:
            sock.sendall(b"\x05\x01\x02")  # SOCKS5, one method offered: user name and password
            reply = b""
            while len(reply) < 2:
                chunk = sock.recv(2 - len(reply))
                if not chunk:
                    break
                reply += chunk
    except OSError:
        return None
    takes = reply == b"\x05\x02"
    with _user_names_lock:
        _user_names[(host, port)] = takes
    if not takes:
        tor_log.warning("The proxy takes no SOCKS user name, so all traffic shares one route (not Tor?)")
    return takes


def _asks_user_names(parts: SplitResult) -> bool:
    """Is this a SOCKS proxy on this machine whose user name isolated() chooses (not the user's own login)?
    A proxy on another machine never gets the names: its operator would see each connection's kind of traffic."""
    return (parts.scheme.lower() == "socks5h" and "@" not in parts.netloc and parts.port is not None
            and bool(parts.hostname) and is_loopback(parts.hostname))


def user_names_known(proxy_url: str | None) -> bool:
    """Is isolated()'s answer for `proxy_url` final? Not for a SOCKS proxy that has not answered yet: it gets
    a user name for now, so a client built then must ask again (proxy_for) before each request, and be
    rebuilt when the address changes, or a proxy that takes none (``ssh -D``) never works until a restart."""
    if not proxy_url:
        return True
    parts = urlsplit(proxy_url)
    if not _asks_user_names(parts):
        return True
    with _user_names_lock:
        return (parts.hostname, parts.port) in _user_names


def isolated(proxy_url: str, purpose: Purpose) -> str:
    """`proxy_url` with `purpose`'s own SOCKS user name, so Tor gives it its own circuit. Unchanged for
    an http(s) proxy, a URL that already has a user name (the user's own login), a proxy on another
    machine (its operator would see the names, which label each connection's kind of traffic), or a
    proxy that answers and takes none. A proxy that cannot be asked right now (Tor not started yet) gets
    the name: nothing goes out until it answers (#260), and then it is most likely Tor;
    user_names_known() says to ask again."""
    parts = urlsplit(proxy_url)
    if not _asks_user_names(parts):
        return proxy_url
    if accepts_user_names(parts.hostname, parts.port) is False:
        return proxy_url
    return urlunsplit(parts._replace(netloc=f"ethps-{purpose}:{SOCKS_PASSWORD}@{parts.netloc}"))


def parse_proxy_url(raw: str | None) -> Egress:
    """Check LLM_PROXY_URL. Empty means direct; anything unusable raises EgressConfigError."""
    value = (raw or "").strip()
    if not value:
        return DIRECT
    fix = f"Fix {PROXY_ENV} in .env (for Tor: socks5h://127.0.0.1:9050), then restart the chat server and the document reader."
    try:
        parts = urlsplit(value)
        port = parts.port  # raises ValueError for a port that is not a number from 0 to 65535
    except ValueError:
        raise EgressConfigError(f"{PROXY_ENV} is not a valid address. {fix}") from None
    scheme = parts.scheme.lower()
    if scheme == "socks5":
        raise EgressConfigError(
            f"{PROXY_ENV} starts with socks5://, which lets this computer look up the model's "
            "address itself, so your network still learns where you connect. Use socks5h:// "
            "instead, then restart the chat server and the document reader."
        )
    if scheme not in ALLOWED_SCHEMES:
        raise EgressConfigError(
            f"{PROXY_ENV} must start with http://, https:// or socks5h://. {fix}"
        )
    if not parts.hostname:
        raise EgressConfigError(f"{PROXY_ENV} has no proxy address after {scheme}://. {fix}")
    if port is None and scheme == "socks5h":
        raise EgressConfigError(f"{PROXY_ENV} needs the proxy's port, such as :9050 for Tor. {fix}")
    if parts.path not in ("", "/") or parts.query or parts.fragment:
        raise EgressConfigError(
            f"{PROXY_ENV} must be only the proxy's address, with no path after it. {fix}"
        )
    return Egress(proxy_url=value)


def check_setting(env: Mapping[str, str] | None = None) -> None:
    """At start: EgressConfigError when LLM_PROXY_URL is set but cannot be used. The chat server and the
    document reader then refuse to start, so a typo never sends everything directly (#260)."""
    parse_proxy_url((env if env is not None else os.environ).get(PROXY_ENV))


def load_egress(env: Mapping[str, str] | None = None) -> Egress:
    """The route from the environment. Call it after .env is loaded. An unusable value has already
    stopped the servers at start (check_setting); here it is logged and means direct."""
    try:
        return parse_proxy_url((env if env is not None else os.environ).get(PROXY_ENV))
    except EgressConfigError as error:
        log.error("%s Until then, connections go directly.", error)
        return DIRECT


@contextmanager
def allow_direct(allowed: bool) -> Iterator[None]:
    """For the request being handled: may it go directly if the proxy cannot be used? True only when the
    user clicked the page's "without hiding my address" button for this request."""
    token, used = _direct_ok.set(allowed), _direct_used.set(False)
    try:
        yield
    finally:
        _direct_ok.reset(token)
        _direct_used.reset(used)


def direct_allowed() -> bool:
    return _direct_ok.get()


def used_direct() -> bool:
    """Inside allow_direct: did a request go directly?"""
    return _direct_used.get()


def proxy_answers(proxy_url: str) -> bool:
    """Does anything listen at the proxy's address? A plain connection, closed at once: nothing is sent."""
    parts = urlsplit(proxy_url)
    port = parts.port or {"http": 80, "https": 443}.get(parts.scheme.lower(), 1080)
    try:
        with socket.create_connection((parts.hostname or "", port), timeout=PROBE_TIMEOUT_S):
            return True
    except OSError:
        return False


def private_connection(egress: Egress, now: float | None = None) -> Literal["off", "ok", "down"]:
    """For /health: "off" (no proxy set), "ok" (the proxy answers and the last request through it went
    through) or "down" (it does not answer, or the last request through it failed). Whether it answers is
    asked at most every STATUS_CACHE_S seconds."""
    global _status
    if not egress.proxy_url:
        return "off"
    now = time.monotonic() if now is None else now
    if _status is None or _status[1] != egress.proxy_url or now - _status[0] > STATUS_CACHE_S:
        _status = (now, egress.proxy_url, proxy_answers(egress.proxy_url))
    return "ok" if _status[2] and not _proxy_failed else "down"


def refused(what: str, proxy: str) -> PrivateConnectionError:
    """The error for `what`, which was not sent because `proxy` could not be used: logged, with the reason."""
    global _proxy_failed
    _proxy_failed = True
    reason: PrivateReason = "unreachable" if proxy_answers(proxy) else "down"
    tor_log.warning("%s: NOT SENT, the proxy %s", what, "does not answer" if reason == "down" else "could not reach it")
    log.warning("%s: not sent: the proxy (%s) %s", what, PROXY_ENV,
                "does not answer" if reason == "down" else "answers but could not reach it")  # fmt: skip
    return PrivateConnectionError(what, reason)


#: Statuses a site answers a Tor exit it refuses with (a challenge or block page instead of the answer).
BLOCK_STATUSES = frozenset({403, 429, 503})
#: Headers of the bot protections that refuse many Tor exits: Cloudflare and Vercel mark a challenge so.
_MITIGATION_HEADERS = ("cf-mitigated", "x-vercel-mitigated")
_BLOCKING_SERVERS = ("cloudflare", "vercel")
#: Fresh circuits a model request tries when the service refuses the exit, before it gives up.
CIRCUIT_RETRIES = 2


def exit_refused(status: int, headers: Mapping[str, str], *, api: bool = False) -> bool:
    """Did a site answer a request through Tor with a block or challenge page, not its answer? Cloudflare and
    Vercel mark theirs (cf-mitigated, x-vercel-mitigated), or send an HTML refusal from their server. A JSON
    error from a server behind Cloudflare is the service's own answer (OpenRouter's rate limit), never a block.
    `api`: the site is an API that answers errors in JSON, so any HTML refusal is a block page (Google's robot
    page for Gemini). Only meaningful for a request that went through the proxy."""
    if status not in BLOCK_STATUSES:
        return False
    lower = {k.lower(): v for k, v in headers.items()}
    if any(h in lower for h in _MITIGATION_HEADERS):
        return True
    if lower.get("content-type", "").split(";", 1)[0].strip().lower() != "text/html":
        return False
    return api or any(s in lower.get("server", "").lower() for s in _BLOCKING_SERVERS)


def fresh_circuit(proxy_url: str) -> str:
    """`proxy_url` with a new SOCKS user name of the same purpose, so Tor builds a new circuit (another exit)
    for one retry. Unchanged when the URL has no user name of ours (isolated() chose none)."""
    parts = urlsplit(proxy_url)
    if not (parts.username or "").startswith("ethps-"):
        return proxy_url
    purpose = parts.username.split("-", 2)[1]
    host = parts.netloc.rsplit("@", 1)[1]
    return urlunsplit(parts._replace(netloc=f"ethps-{purpose}-{secrets.token_hex(4)}:{SOCKS_PASSWORD}@{host}"))


def note_sent(what: str, proxy: str | None) -> None:
    """Tor log: `what` went through the proxy, or directly because none is set for it. Through the proxy,
    /health says "ok" again."""
    global _proxy_failed
    if proxy:
        _proxy_failed = False
    tor_log.info("%s: %s", what, "through the proxy" if proxy else "direct (no proxy set)")


def note_direct(what: str) -> None:
    """The proxy could not be used and the user allowed `what` to go directly: logged, and went_direct()
    is True."""
    global _went_direct, _proxy_failed
    _went_direct = True
    _proxy_failed = True
    _direct_used.set(True)
    tor_log.warning("%s: DIRECT, the user allowed it because the proxy could not be used", what)
    log.warning("%s: sent directly, as the user allowed: it sees this computer's internet address", what)


def went_direct() -> bool:
    """True once any request was sent directly with the user's consent."""
    return _went_direct
