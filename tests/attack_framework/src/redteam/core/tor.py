"""Which Tor exit a destination saw: asked of the local Tor's control port.

Tor picks a circuit per stream, and a keep-alive connection keeps its stream, so the exit a site sees is
the last hop of the circuit carrying the stream to that host. Once the exit has resolved the name, Tor
reports the stream's target as an IP, so the hostname is taken from the stream's NEW event instead: this
client subscribes to STREAM events and remembers, per stream, the host asked for, the SOCKS user name and
the circuit.

The suite gives each lane its own SOCKS user name (Tor's default IsolateSOCKSAuth then keeps lanes on
separate circuits, as separate users' Tor clients would be), and all of a lane's doors share it, like the
system's one proxy setting. The user name also tells this lookup which lane a stream belongs to.

Needs ControlPort in torrc (e.g. `ControlPort 9051` with `CookieAuthentication 1`, or
`HashedControlPassword`). Without it, the observer falls back to check.torproject.org and marks the
result approximate.
"""

from __future__ import annotations

import queue
import re
import socket
import threading
import time
from pathlib import Path

KV = re.compile(r'(\w+)=("(?:[^"\\]|\\.)*"|\S+)')


class TorControlError(Exception):
    pass


class TorControl:
    def __init__(self, host: str = "127.0.0.1", port: int = 9051, password: str | None = None, timeout_s: float = 10):
        self._lock = threading.Lock()
        self._sock = socket.create_connection((host, port), timeout=timeout_s)
        self._sock.settimeout(None)
        self._file = self._sock.makefile("rwb")
        self._replies: queue.Queue[list[str]] = queue.Queue()
        self._timeout = timeout_s
        self.streams: dict[str, dict] = {}  # stream id -> {host, user, circuit, t}
        self._exits: dict[str, str] = {}  # circuit id -> exit IP (only exits found; a miss is asked again)
        self._closed = False
        self._reader = threading.Thread(target=self._read, name="tor-control", daemon=True)
        self._reader.start()
        self._authenticate(password)
        self._command("SETEVENTS STREAM")

    # ---- protocol

    def _read(self) -> None:
        reply: list[str] = []
        try:
            while True:
                raw = self._file.readline()
                if not raw:
                    break
                line = raw.decode(errors="replace").rstrip("\r\n")
                if line.startswith("650"):
                    if line.startswith("650 "):
                        self._event(line[4:])
                    continue
                if line[3:4] == "+":  # a data block until a lone "."
                    reply.append(line[4:])
                    while True:
                        more = self._file.readline()
                        if not more:  # the connection closed inside the block
                            raise ConnectionError("control connection closed mid-reply")
                        data = more.decode(errors="replace").rstrip("\r\n")
                        if data == ".":
                            break
                        reply.append(data)
                    continue
                reply.append(line)
                if line[3:4] == " ":
                    self._replies.put(reply)
                    reply = []
        except OSError:
            pass
        self._closed = True
        self._replies.put(["551 control connection closed"])

    def _command(self, line: str) -> list[str]:
        with self._lock:
            if self._closed:
                raise TorControlError("551 control connection closed")
            # A reply that arrived after an earlier command timed out would otherwise answer this one,
            # and every later command would get the reply meant for the one before it.
            while not self._replies.empty():
                self._replies.get_nowait()
            self._file.write(line.encode() + b"\r\n")
            self._file.flush()
            try:
                reply = self._replies.get(timeout=self._timeout)
            except queue.Empty as error:
                raise TorControlError(f"no reply to {line.split()[0]}") from error
        last = reply[-1]
        if not last.startswith("250"):
            raise TorControlError(last)
        return [r[4:] if r[:3] == "250" else r for r in reply]

    def _authenticate(self, password: str | None) -> None:
        if password:
            self._command(f'AUTHENTICATE "{password}"')
            return
        info = " ".join(self._command("PROTOCOLINFO 1"))
        cookie = re.search(r'COOKIEFILE="([^"]+)"', info)
        if "COOKIE" in info and cookie:
            data = Path(cookie.group(1).replace("\\\\", "\\")).read_bytes()
            self._command(f"AUTHENTICATE {data.hex()}")
        else:
            self._command("AUTHENTICATE")

    def _event(self, text: str) -> None:
        # STREAM <id> <status> <circuit> <target> [KEY=VALUE ...]
        parts = text.split(" ", 5)
        if len(parts) < 5 or parts[0] != "STREAM":
            return
        _, stream, status, circuit, target = parts[:5]
        extra = {k: v.strip('"') for k, v in KV.findall(parts[5])} if len(parts) > 5 else {}
        entry = self.streams.setdefault(stream, {"host": None, "user": None, "circuit": None, "t": time.time()})
        if status in ("NEW", "NEWRESOLVE"):
            entry["host"] = target.rsplit(":", 1)[0].lower()
            entry["user"] = extra.get("SOCKS_USERNAME")
        if circuit != "0":
            entry["circuit"] = circuit
        entry["t"] = time.time()
        if len(self.streams) > 5000:  # keep the newest
            for old in sorted(self.streams, key=lambda s: self.streams[s]["t"])[:1000]:
                self.streams.pop(old, None)

    # ---- lookups

    def exit_for(self, host: str, user: str | None = None) -> str | None:
        """The IP of the exit carrying the newest stream to `host` (for SOCKS user `user`, when given)."""
        host = host.lower()
        # user None: any stream; "" : only streams without a SOCKS user name (another program on this Tor).
        candidates = [s for s in list(self.streams.values())
                      if s["host"] == host and s["circuit"] and (user is None or (s["user"] or "") == user)]
        if not candidates:
            return None
        circuit = max(candidates, key=lambda s: s["t"])["circuit"]
        if circuit not in self._exits:
            found = self._circuit_exit(circuit)  # None while the circuit is still being built: ask again next time
            if found is None:
                return None
            self._exits[circuit] = found
        return self._exits[circuit]

    def _circuit_exit(self, circuit: str) -> str | None:
        for line in self._command("GETINFO circuit-status"):
            parts = line.replace("circuit-status=", "").split()
            if len(parts) >= 3 and parts[0] == circuit:
                fingerprint = parts[2].split(",")[-1].split("~")[0].lstrip("$")
                for entry in self._command(f"GETINFO ns/id/{fingerprint}"):
                    fields = entry.split()
                    if fields and fields[0] == "r" and len(fields) >= 7:
                        return fields[6]  # r nickname identity digest date time IP ORPort DirPort
        return None

    def close(self) -> None:
        # shutdown() first: close() alone leaves the connection open while the reader's file still holds it, and
        # the reader thread stays blocked; after a shutdown its read returns end-of-file and it exits.
        for step in (lambda: self._sock.shutdown(socket.SHUT_RDWR), self._sock.close):
            try:
                step()
            except OSError:
                pass
