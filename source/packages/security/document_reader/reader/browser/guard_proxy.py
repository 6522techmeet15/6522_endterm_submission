"""The guard proxy between the browser that opens a JavaScript page and the network (#305).

The browser is started with this proxy for everything, loopback included (``--proxy-bypass-list=<-loopback>``),
and does no DNS lookups itself, so every connection the page's scripts make comes here first and gets the
same guards as a typed link (reader/web/probe.py ``fetch``):

- only https (``CONNECT`` to port 443) and plain http (absolute-form requests to port 80);
- a host on the scam list is never contacted;
- without an upstream proxy, the name is looked up once and every address must be public
  (``public_addresses``); the connection then goes to that address, so a second DNS answer cannot point it
  at this computer or the local network;
- with an upstream proxy (LLM_PROXY_URL, Tor) nothing is looked up here: the name must look public
  (``assert_proxiable``) and goes to the proxy (socks5h, or an http(s) proxy's CONNECT). When the proxy
  cannot be reached, the connection goes directly only if the user allowed it (#260);
- per run: at most ``GUARD_MAX_CONNECTIONS`` connections and ``GUARD_MAX_BYTES`` both ways, and nothing
  after the deadline.

It never reads https traffic (the tunnel is opaque) and never answers with page or error text: a refused
connection gets a bare status line. It listens on 127.0.0.1 on a random port for the run only. Another
program on this computer could use it during that time, but it only lets out what the page could reach.
"""

from __future__ import annotations

import base64
import ipaddress
import re
import selectors
import socket
import ssl
import threading
import time
from dataclasses import dataclass, field
from typing import Callable
from urllib.parse import unquote, urlsplit

from reader.limits import GUARD_HTTP_PORTS, GUARD_MAX_BYTES, GUARD_MAX_CONNECTIONS, GUARD_MAX_HEAD_BYTES, GUARD_TLS_PORTS
from reader.links.network_guard import BlockedTarget, assert_proxiable, public_addresses

Resolve = Callable[..., list[str]]

_HOST = re.compile(r"^[a-z0-9._-]{1,253}$|^\[?[0-9a-f:.]{2,45}\]?$")
_HOP_HEADERS = frozenset({b"proxy-connection", b"proxy-authorization", b"connection", b"keep-alive"})
_CONNECT_TIMEOUT_S = 10.0


class Refused(Exception):
    """A connection the guard does not make. ``kind``: private, scam, port, request, upstream, down, cap."""

    def __init__(self, kind: str) -> None:
        super().__init__(kind)
        self.kind = kind


@dataclass
class Upstream:
    scheme: str  # socks5h, http or https
    host: str
    port: int
    user: str | None = None
    password: str | None = None

    @classmethod
    def from_url(cls, url: str) -> Upstream:
        parts = urlsplit(url)
        scheme = parts.scheme.lower()
        if scheme not in ("socks5h", "http", "https") or not parts.hostname:
            # error-message-ok: internal; the host checked LLM_PROXY_URL before the job was made
            raise ValueError("unsupported proxy")
        port = parts.port or {"socks5h": 1080, "http": 80, "https": 443}[scheme]
        user = unquote(parts.username) if parts.username else None
        password = unquote(parts.password) if parts.password else None
        return cls(scheme, parts.hostname, port, user, password)


@dataclass
class Stats:
    connections: int = 0
    bytes: int = 0
    blocked_private: int = 0
    blocked_scam: int = 0
    blocked_other: int = 0
    proxy_down: int = 0
    over_cap: int = 0
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def as_dict(self) -> dict[str, int]:
        with self._lock:
            return {"connections": self.connections, "bytes": self.bytes, "blocked_private": self.blocked_private,
                    "blocked_scam": self.blocked_scam, "blocked_other": self.blocked_other,
                    "proxy_down": self.proxy_down, "over_cap": self.over_cap}


def _recv_exact(sock: socket.socket, n: int) -> bytes:
    data = b""
    while len(data) < n:
        chunk = sock.recv(n - len(data))
        if not chunk:
            raise Refused("upstream")
        data += chunk
    return data


def _read_head(sock: socket.socket, buffered: bool) -> tuple[bytes, bytes]:
    """(head without the blank line, bytes read after it). ``buffered=False`` reads one byte at a time,
    so nothing after the head is taken from a proxy's answer."""
    data = b""
    while b"\r\n\r\n" not in data:
        if len(data) > GUARD_MAX_HEAD_BYTES:
            raise Refused("request")
        chunk = sock.recv(4096 if buffered else 1)
        if not chunk:
            raise Refused("request")
        data += chunk
    head, _, rest = data.partition(b"\r\n\r\n")
    return head, rest


def _clean_host(host: str) -> str:
    """The host, lowercased and checked; ``Refused("request")`` for anything that is not a plain name or
    an IP address (a browser always sends names in their ASCII form)."""
    name = host.strip().lower().rstrip(".")
    if not _HOST.match(name):
        raise Refused("request")
    return name.strip("[]")


def _split_host_port(target: str) -> tuple[str, int]:
    host, sep, port = target.rpartition(":")
    if not sep or not port.isdigit() or not host:
        raise Refused("request")
    return _clean_host(host), int(port)


class GuardProxy:
    """One run's proxy. ``start()`` returns its port; ``stop()`` closes it and every open connection."""

    def __init__(self, *, deadline: float, upstream: str | None = None, allow_direct: bool = False,
                 listed: Callable[[str], bool] | None = None, resolve: Resolve = public_addresses,
                 max_connections: int = GUARD_MAX_CONNECTIONS, max_bytes: int = GUARD_MAX_BYTES,
                 tls_ports: frozenset[int] = GUARD_TLS_PORTS, http_ports: frozenset[int] = GUARD_HTTP_PORTS) -> None:
        self.deadline = deadline
        self.tls_ports, self.http_ports = tls_ports, http_ports
        self.upstream = Upstream.from_url(upstream) if upstream else None
        self.allow_direct = allow_direct
        self.listed = listed
        self.resolve = resolve
        self.max_connections = max_connections
        self.max_bytes = max_bytes
        self.stats = Stats()
        self._stopped = threading.Event()
        self._open: set[socket.socket] = set()
        self._open_lock = threading.Lock()
        self._listener: socket.socket | None = None

    # -- lifecycle
    def start(self) -> int:
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.bind(("127.0.0.1", 0))
        listener.listen(64)
        listener.settimeout(0.25)
        self._listener = listener
        port = listener.getsockname()[1]  # before the loop starts: it closes the listener at the deadline
        threading.Thread(target=self._accept_loop, daemon=True).start()
        return port

    def stop(self) -> None:
        self._stopped.set()
        if self._listener is not None:
            self._listener.close()
        with self._open_lock:
            for sock in list(self._open):
                try:
                    sock.close()
                except OSError:
                    pass
            self._open.clear()

    def _remaining(self) -> float:
        return self.deadline - time.monotonic()

    def _track(self, sock: socket.socket) -> socket.socket:
        with self._open_lock:
            self._open.add(sock)
        return sock

    def _untrack(self, sock: socket.socket | None) -> None:
        if sock is None:
            return
        with self._open_lock:
            self._open.discard(sock)
        try:
            sock.close()
        except OSError:
            pass

    def _accept_loop(self) -> None:
        assert self._listener is not None
        try:
            self._accept_until_done(self._listener)
        finally:
            self._listener.close()  # past the deadline nothing more is taken

    def _accept_until_done(self, listener: socket.socket) -> None:
        while not self._stopped.is_set() and self._remaining() > 0:
            try:
                conn, _ = listener.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            with self.stats._lock:
                self.stats.connections += 1
                over = self.stats.connections > self.max_connections
                if over:
                    self.stats.over_cap += 1
            if over:
                try:  # take the waiting request first: closing with it unread resets the connection
                    conn.settimeout(0.2)
                    conn.recv(GUARD_MAX_HEAD_BYTES)
                except OSError:
                    pass
                self._answer(conn, 503)
                conn.close()
                continue
            threading.Thread(target=self._serve, args=(self._track(conn),), daemon=True).start()

    # -- one connection
    @staticmethod
    def _answer(conn: socket.socket, status: int) -> None:
        reason = {200: "Connection Established", 400: "Bad Request", 403: "Forbidden", 502: "Bad Gateway",
                  503: "Service Unavailable"}[status]
        extra = b"" if status == 200 else b"Content-Length: 0\r\nConnection: close\r\n"
        try:
            conn.sendall(f"HTTP/1.1 {status} {reason}\r\n".encode() + extra + b"\r\n")
        except OSError:
            pass

    def _count_refusal(self, kind: str) -> int:
        with self.stats._lock:
            if kind == "private":
                self.stats.blocked_private += 1
            elif kind == "scam":
                self.stats.blocked_scam += 1
            elif kind == "down":
                self.stats.proxy_down += 1
            elif kind == "cap":
                self.stats.over_cap += 1
            else:
                self.stats.blocked_other += 1
        return {"request": 400, "upstream": 502, "down": 502, "cap": 503}.get(kind, 403)

    def _serve(self, conn: socket.socket) -> None:
        upstream: socket.socket | None = None
        try:
            conn.settimeout(max(0.1, min(self._remaining(), _CONNECT_TIMEOUT_S)))
            head, rest = _read_head(conn, buffered=True)
            first, *header_lines = head.split(b"\r\n")
            parts = first.split(b" ")
            if len(parts) != 3 or not parts[2].startswith(b"HTTP/1."):
                raise Refused("request")
            method, target, version = (p.decode("ascii", errors="strict") for p in parts)
            if method == "CONNECT":
                host, port = _split_host_port(target)
                if port not in self.tls_ports:
                    raise Refused("port")
                upstream = self._track(self._open_to(host, port))
                self._answer(conn, 200)
                if rest:
                    self._send(upstream, rest)
            else:
                url = urlsplit(target)
                if url.scheme.lower() != "http" or not url.hostname:
                    raise Refused("request")
                host, port = _clean_host(url.hostname), url.port or 80
                if port not in self.http_ports:
                    raise Refused("port")
                upstream = self._track(self._open_to(host, port))
                path = (url.path or "/") + (f"?{url.query}" if url.query else "")
                kept = [line for line in header_lines
                        if line and line.split(b":", 1)[0].strip().lower() not in _HOP_HEADERS]
                request = f"{method} {path} {version}\r\n".encode("ascii") + b"".join(line + b"\r\n" for line in kept)
                self._send(upstream, request + b"Connection: close\r\n\r\n" + rest)
            self._pipe(conn, upstream)
        except Refused as refused:
            self._answer(conn, self._count_refusal(refused.kind))
        except (OSError, UnicodeError, ValueError):
            self._answer(conn, 502)
        finally:
            self._untrack(upstream)
            self._untrack(conn)

    def _send(self, sock: socket.socket, data: bytes) -> None:
        if not self._add_bytes(len(data)):
            raise Refused("cap")
        sock.sendall(data)

    def _add_bytes(self, n: int) -> bool:
        with self.stats._lock:
            self.stats.bytes += n
            if self.stats.bytes > self.max_bytes:
                self.stats.over_cap += 1
                return False
            return True

    def _pipe(self, a: socket.socket, b: socket.socket) -> None:
        """Copy both ways until both sides close, the byte cap is reached or the deadline passes."""
        sel = selectors.DefaultSelector()
        peers = {a: b, b: a}
        for sock in peers:
            sock.setblocking(False)
            sel.register(sock, selectors.EVENT_READ)
        open_sides = 2
        try:
            while open_sides and not self._stopped.is_set():
                remaining = self._remaining()
                if remaining <= 0:
                    return
                for key, _ in sel.select(timeout=min(remaining, 1.0)):
                    src: socket.socket = key.fileobj  # type: ignore[assignment]
                    try:
                        data = src.recv(65536)
                    except (BlockingIOError, InterruptedError, ssl.SSLWantReadError, ssl.SSLWantWriteError):
                        continue
                    if not data:
                        sel.unregister(src)
                        open_sides -= 1
                        try:
                            peers[src].shutdown(socket.SHUT_WR)
                        except OSError:
                            pass
                        continue
                    if not self._add_bytes(len(data)):
                        return
                    dst = peers[src]
                    dst.setblocking(True)
                    dst.settimeout(max(0.1, min(self._remaining(), _CONNECT_TIMEOUT_S)))
                    dst.sendall(data)
                    dst.setblocking(False)
        finally:
            sel.close()

    # -- reaching a host
    def _open_to(self, host: str, port: int) -> socket.socket:
        if self.listed is not None and self.listed(host):
            raise Refused("scam")
        timeout = max(0.1, min(self._remaining(), _CONNECT_TIMEOUT_S))
        if self.upstream is None:
            return self._direct(host, port, timeout)
        try:
            assert_proxiable(host)
        except BlockedTarget:
            raise Refused("private") from None
        try:
            sock = socket.create_connection((self.upstream.host, self.upstream.port), timeout=timeout)
        except OSError:
            if not self.allow_direct:
                raise Refused("down") from None
            with self.stats._lock:
                self.stats.proxy_down += 1
            return self._direct(host, port, timeout)
        try:
            return self._tunnel(sock, host, port)
        except BaseException:
            sock.close()
            raise

    def _direct(self, host: str, port: int, timeout: float) -> socket.socket:
        try:
            addresses = self.resolve(host, timeout=timeout)
        except BlockedTarget:
            raise Refused("private") from None
        except (OSError, UnicodeError, ValueError):
            raise Refused("upstream") from None
        return socket.create_connection((addresses[0], port), timeout=timeout)

    def _tunnel(self, sock: socket.socket, host: str, port: int) -> socket.socket:
        """``sock`` (or its TLS wrapper, for an https proxy) once the proxy has connected it to host:port."""
        up = self.upstream
        assert up is not None
        if up.scheme == "socks5h":
            self._socks(sock, host, port, up)
            return sock
        if up.scheme == "https":
            sock = ssl.create_default_context().wrap_socket(sock, server_hostname=up.host)
        target = f"[{host}]:{port}" if ":" in host else f"{host}:{port}"
        auth = b""
        if up.user is not None:
            token = base64.b64encode(f"{up.user}:{up.password or ''}".encode()).decode("ascii")
            auth = f"Proxy-Authorization: Basic {token}\r\n".encode("ascii")
        sock.sendall(f"CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n".encode("ascii") + auth + b"\r\n")
        head, _ = _read_head(sock, buffered=False)
        status = head.split(b"\r\n", 1)[0].split(b" ")
        if len(status) < 2 or status[1] != b"200":
            raise Refused("upstream")
        return sock

    @staticmethod
    def _socks(sock: socket.socket, host: str, port: int, up: Upstream) -> None:
        """socks5h CONNECT by name (RFC 1928), with Tor's user name when there is one (RFC 1929)."""
        sock.sendall(b"\x05\x01" + (b"\x02" if up.user is not None else b"\x00"))
        version, method = _recv_exact(sock, 2)
        if version != 5 or method not in (0, 2):
            raise Refused("upstream")
        if method == 2:
            user, password = (up.user or "").encode(), (up.password or "").encode()
            if not (0 < len(user) < 256 and len(password) < 256):
                raise Refused("upstream")
            sock.sendall(b"\x01" + bytes([len(user)]) + user + bytes([len(password)]) + password)
            if _recv_exact(sock, 2)[1] != 0:
                raise Refused("upstream")
        try:
            ip = ipaddress.ip_address(host)
            address = (b"\x01" if ip.version == 4 else b"\x04") + ip.packed
        except ValueError:
            name = host.encode("ascii")
            address = b"\x03" + bytes([len(name)]) + name
        sock.sendall(b"\x05\x01\x00" + address + port.to_bytes(2, "big"))
        reply = _recv_exact(sock, 4)
        if reply[0] != 5 or reply[1] != 0:
            raise Refused("upstream")
        skip = {1: 4, 4: 16}.get(reply[3])
        if skip is None:
            skip = _recv_exact(sock, 1)[0] if reply[3] == 3 else -1
        if skip < 0:
            raise Refused("upstream")
        _recv_exact(sock, skip + 2)
