"""The observer: local front doors for the outside parties, recording what each one receives.

Each door listens on 127.0.0.1 and forwards to the real party (OpenRouter, a Sepolia node, ...) by the
route the configuration calls for, so the party really gets the request from that IP. On the way it
writes one Observation per request: what the party saw, when, from which IP, under which account.

Why doors and not a man-in-the-middle on the system's own traffic: the system never proxies loopback
addresses (its egress module treats 127.0.0.1/localhost/::1 as this machine), so pointing its model
and node settings at a door needs no certificate tricks and no code change. The cost is that the
door, not the system, makes the upstream connection. The door copies the system's documented route
(direct, or the same Tor SOCKS port with no isolation credentials), and the run records which route it
used; whether the system itself would have fallen back to direct is a separate probe (see docs/redteam/identity-threat-model.md).

Doors:
  model_provider  in front of the model company (LLM_BASE_URL), or of the zkAPI client (ZKAPI_BASE_URL)
  app_rpc         in front of the node the chat server relays to (ETHPS_RPC_URL)
  wallet_rpc      the wallet's node; also signs for the simulated users' test keys, as MetaMask would

The wallet door answers only the harness. Its signer spends the lane's test ETH, and its only callers are the
harness's own clients in this process (the MetaMask stand-in's Rpc, RawWallet). So it refuses any request a web
page could send (one with an Origin header, or a Host other than its own loopback address), and it signs only
for a caller holding WALLET_SECRET: made per process, never put in the environment the system under test gets,
never forwarded to the node and never recorded.
"""

from __future__ import annotations

import hashlib
import hmac
import itertools
import json
import os
import secrets
import sys
import threading
import time
from collections.abc import Callable
from dataclasses import asdict, dataclass, field, is_dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import httpx
from eth_account import Account
from eth_utils import keccak

from redteam.core.records import Observation, Source, append_jsonl
from redteam.core.tor import TorControl, TorControlError

MAX_BODY = 2_000_000  # bytes of a body kept in a record; the rest is cut
HOP_HEADERS = {"host", "content-length", "connection", "keep-alive", "transfer-encoding", "accept-encoding", "proxy-connection"}
SIGNING_METHODS = {"eth_sendTransaction", "eth_sign", "personal_sign", "eth_signTypedData", "eth_signTypedData_v3",
                   "eth_signTypedData_v4", "eth_accounts", "eth_requestAccounts"}
WALLET_SECRET_HEADER = "x-redteam-wallet"
WALLET_SECRET = secrets.token_urlsafe(24)
UNAUTHORIZED = 4100  # EIP-1193: the caller is not authorised


def wallet_headers() -> dict[str, str]:
    """The header the harness's own clients send to a wallet door: without it the door signs nothing."""
    return {WALLET_SECRET_HEADER: WALLET_SECRET}


def key_hash(secret: str) -> str:
    return "acct-" + hashlib.sha256(secret.encode()).hexdigest()[:12]


@dataclass
class Route:
    """How a door reaches its party. `tor` uses the SOCKS port with no credentials, like the system."""

    kind: str = "direct"  # direct | tor | proxy
    proxy_url: str | None = None  # socks5h://127.0.0.1:9050 for tor (with a lane's user name in a suite)

    @property
    def socks_user(self) -> str:
        """The SOCKS user name in the proxy URL ("" for none): Tor isolates circuits by it."""
        return (urlsplit(self.proxy_url).username or "") if self.proxy_url else ""

    def client(self, timeout_s: float) -> httpx.Client:
        return httpx.Client(timeout=timeout_s, proxy=self.proxy_url if self.kind != "direct" else None, trust_env=False)


class Identity:
    """The IP each party sees: the user's own for direct routes, the Tor exit for tor routes.

    With a Tor control port the exit is exact: the circuit that carried the stream to that host. Without one,
    the exit is a guess: check.torproject.org asked over the same SOCKS user name (so, most likely, the same
    circuit), recorded with `exact: false`, and attacks never join on it. The guess is refreshed in the
    background, so a door never waits on it."""

    REFRESH_S = 60.0

    def __init__(self, public_ip: str | None, tor_control: TorControl | None, check_proxy: str | None = None):
        self.public_ip = public_ip
        self.tor = tor_control
        self.check_proxy = check_proxy  # used only when a route names no proxy of its own
        self._guesses: dict[str, tuple[float, str | None]] = {}  # proxy URL -> (when fetched, exit IP)
        self._fetching: set[str] = set()
        self._lock = threading.Lock()

    def prefetch(self, route: Route) -> None:
        if route.kind != "direct" and self.tor is None:
            self._guess(route.proxy_url or self.check_proxy)

    def source(self, route: Route, host: str) -> tuple[Source, str]:
        if route.kind == "direct":
            return Source(ip=self.public_ip, kind="user"), "public_ip"
        kind = "tor_exit" if route.kind == "tor" else "proxy"
        if self.tor is not None:
            try:
                ip = self.tor.exit_for(host, route.socks_user)
                if ip:
                    return Source(ip=ip, kind=kind), "tor_control"
            except (TorControlError, OSError):
                pass
        return Source(ip=self._guess(route.proxy_url or self.check_proxy), kind=kind, exact=False), "check_api_approximate"

    def _guess(self, proxy: str | None) -> str | None:
        key = proxy or ""
        with self._lock:
            fetched, ip = self._guesses.get(key, (0.0, None))
            if time.time() - fetched > self.REFRESH_S and key not in self._fetching:
                self._fetching.add(key)
                threading.Thread(target=self._fetch, args=(key, proxy), name="exit-guess", daemon=True).start()
        return ip

    def _fetch(self, key: str, proxy: str | None) -> None:
        try:
            with httpx.Client(timeout=30, proxy=proxy, trust_env=False) as client:
                ip = client.get("https://check.torproject.org/api/ip").json().get("IP")
        except (httpx.HTTPError, ValueError):
            ip = None
        with self._lock:
            self._guesses[key] = (time.time(), ip)
            self._fetching.discard(key)


@dataclass
class Door:
    vantage: str
    observer: str
    port: int
    upstream: str  # scheme://host[:port], paths pass through
    route: Route = field(default_factory=Route)  # how the door forwards
    # How the party sees the request arrive, when that differs from the door's own route: a door in front
    # of the zkAPI client forwards on loopback, and the client then reaches OpenRouter by its own route.
    seen: Route | None = None
    # authorization: the party ties requests to the hash of the Authorization header.
    # zkapi: the door sits before the zkAPI client, so it never sees the key the client buys; the client's
    #        key policy (one key per `zkapi_key_window_s` seconds, 0 = a fresh key every request) is modelled.
    # none: no account (public nodes).
    account_mode: str = "authorization"
    zkapi_key_window_s: float = 0
    signer: Any = None  # a Signer for wallet_rpc
    seen_host: str | None = None  # the host the party is, for the Tor exit lookup (default: the upstream's)
    timeout_s: float = 600
    # In tamper mode, a redteam.integrity.tamper.Tamper: it rewrites this party's answer on the way back to
    # ETHPS (a node's eth_call result, a receipt, or the model's reply). None in a plain observation run.
    tamper: Any = None


class Recorder:
    def __init__(self, path: Path, run: str, config: str, on_write: Callable[[Observation], None] | None = None):
        self.path = path
        self.run = run
        self.config = config
        self.on_write = on_write  # the suite page's live feed
        self._ids = itertools.count(1)
        self._lock = threading.Lock()
        self._zkapi_key = (0, -1e18)  # (key number, when that key was bought)
        self._in_flight = 0  # requests a door has received and not yet recorded
        self._last = time.time()  # the last time a request arrived or a record was written

    def next_id(self) -> str:
        with self._lock:
            return f"{self.config or 'obs'}-{next(self._ids):06d}"

    def begin(self) -> None:
        with self._lock:
            self._in_flight += 1
            self._last = time.time()

    def end(self) -> None:
        with self._lock:
            self._in_flight = max(0, self._in_flight - 1)
            self._last = time.time()

    def write(self, obs: Observation) -> None:
        with self._lock:
            append_jsonl(self.path, obs)
            self._last = time.time()
        if self.on_write is not None:
            try:
                self.on_write(obs)
            except Exception:  # noqa: BLE001 - the live feed must never break recording
                pass

    def wait_quiet(self, quiet_s: float = 1.5, timeout_s: float = 60.0, busy: Callable[[], bool] | None = None) -> bool:
        """Wait until no door is handling a request and nothing arrived for `quiet_s`: the evidence of what just
        happened is all on disk. `busy` adds another source (the CLI door's calls in flight). False on timeout."""
        deadline = time.time() + timeout_s
        while time.time() < deadline:
            with self._lock:
                idle = self._in_flight == 0 and time.time() - self._last >= quiet_s
            if idle and not (busy is not None and busy()):
                return True
            time.sleep(0.2)
        return False

    def zkapi_account(self, window_s: float, now: float) -> str:
        """The key the client would use now: a new one when the last is older than its reuse window."""
        with self._lock:
            number, bought = self._zkapi_key
            if window_s <= 0 or now - bought >= window_s:
                self._zkapi_key = (number + 1, now)
            return f"zkkey-{self._zkapi_key[0]}"


def _parse(raw: bytes) -> Any:
    if not raw:
        return None
    try:
        return json.loads(raw[:MAX_BODY])
    except ValueError:
        return raw[:MAX_BODY].decode(errors="replace")


def raw_tx_facts(raw_hex: str) -> dict:
    """Sender and hash of a signed transaction: anyone holding the bytes can recover both."""
    raw = bytes.fromhex(raw_hex[2:] if raw_hex.startswith("0x") else raw_hex)
    return {"sender": Account.recover_transaction(raw).lower(), "tx_hash": "0x" + keccak(raw).hex().removeprefix("0x")}


def _rpc_error(parsed: Any, code: int, message: str) -> Any:
    """A JSON-RPC error for each call in the request (one object for a single call, a list for a batch)."""
    def one(item: Any) -> dict:
        return {"jsonrpc": "2.0", "id": item.get("id") if isinstance(item, dict) else None, "error": {"code": code, "message": message}}

    return [one(item) for item in parsed] if isinstance(parsed, list) and parsed else one(parsed)


def _signing(parsed: Any) -> bool:
    if isinstance(parsed, dict):
        return parsed.get("method") in SIGNING_METHODS
    return isinstance(parsed, list) and any(isinstance(item, dict) and item.get("method") in SIGNING_METHODS for item in parsed)


def _tamper_reply(tamper: Any, request: dict, reply: dict) -> tuple[dict, Any]:
    """One JSON-RPC answer through the tamper: a result is offered to apply_rpc, an error to apply_rpc_error."""
    if "result" in reply:
        result, change = tamper.apply_rpc(request, reply["result"])
        return ({**reply, "result": result}, change) if change else (reply, None)
    if reply.get("error") is not None and hasattr(tamper, "apply_rpc_error"):
        result, change = tamper.apply_rpc_error(request, reply["error"])
        if change:
            return {"jsonrpc": reply.get("jsonrpc", "2.0"), "id": reply.get("id"), "result": result}, change
    return reply, None


def make_handler(door: Door, recorder: Recorder, identity: Identity):
    client = door.route.client(door.timeout_s)
    upstream = urlsplit(door.upstream)

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_):  # quiet
            pass

        def _forward(self, method: str, path: str, headers: dict[str, str], body: bytes) -> httpx.Response:
            if path in ("", "/") and upstream.path:  # a node URL with a path (e.g. /v3/<key>) is the endpoint
                path = upstream.path + (f"?{upstream.query}" if upstream.query else "")
            url = f"{upstream.scheme}://{upstream.netloc}{path}"
            return client.request(method, url, headers=headers, content=body)

        def _body(self) -> bytes:
            """The request body, whether sent with a length or chunked."""
            if "chunked" in (self.headers.get("transfer-encoding") or "").lower():
                chunks = []
                while True:
                    size = int(self.rfile.readline(65537).split(b";")[0].strip() or b"0", 16)
                    if size == 0:
                        while self.rfile.readline(65537) not in (b"\r\n", b"\n", b""):
                            pass  # trailers
                        return b"".join(chunks)
                    chunks.append(self.rfile.read(size))
                    self.rfile.readline()  # the CRLF after each chunk
            length = int(self.headers.get("content-length") or 0)
            return self.rfile.read(length) if length else b""

        def _handle(self, method: str) -> None:
            recorder.begin()
            try:
                self._serve(method)
            finally:
                recorder.end()

        def _serve(self, method: str) -> None:
            """Answer the request, then reply. The record is written BEFORE the reply goes back, so by the time
            the system has its answer the evidence is on disk (and nothing slow sits in between: the source
            lookup never blocks)."""
            body = self._body()
            t = time.time()
            headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP_HEADERS and k.lower() != WALLET_SECRET_HEADER}
            parsed = _parse(body)
            if door.signer is not None:
                refused = self._refusal(parsed)
                if refused is not None:
                    # Never reaches the node, so nothing to record: a door records what its party sees.
                    self._reply(403, json.dumps(_rpc_error(parsed, UNAUTHORIZED, refused)).encode(), "application/json")
                    return
            if door.signer is not None and _signing(parsed):
                # Answered here, as MetaMask answers on the user's machine: the node never sees a signing request,
                # so it is not recorded. What the node does see (the signer's own reads and the raw send, the
                # reads in a mixed batch) is recorded where it is forwarded.
                self._reply(200, json.dumps(self._sign(method, headers, parsed)).encode(), "application/json")
                return
            try:
                response = self._forward(method, self.path, headers, body)
                status, content, ctype = response.status_code, response.content, response.headers.get("content-type", "application/json")
            except httpx.HTTPError as error:
                status, content, ctype = 502, json.dumps({"error": f"observer could not reach {door.observer}: {error}"}).encode(), "application/json"
            change = None
            if door.tamper is not None and status == 200:
                content, change = self._tamper(parsed, content)
            self._record(t, method, self.path, headers, parsed, len(body), status, content, change)
            self._reply(status, content, ctype)

        def _refusal(self, parsed: Any) -> str | None:
            """Why the wallet door won't answer this request, or None. A browser always sends Origin on a POST, and a
            page that rebinds its own name to 127.0.0.1 sends its own Host; signing also needs the harness's secret."""
            if self.headers.get("origin") is not None:
                return "the wallet door does not answer web pages"
            host = (self.headers.get("host") or "").lower()
            if host not in (f"127.0.0.1:{door.port}", f"localhost:{door.port}"):
                return "the wallet door answers only on its own loopback address"
            secret = self.headers.get(WALLET_SECRET_HEADER) or ""
            if _signing(parsed) and not hmac.compare_digest(secret.encode(), WALLET_SECRET.encode()):
                return "only the harness's own wallet may sign here"
            return None

        def _sign(self, method: str, headers: dict[str, str], parsed: Any) -> Any:
            """The wallet's signing calls, answered by the signer (as MetaMask would, locally); in a batch, the
            other calls still go to the node, and the answers come back in the batch's order."""
            if isinstance(parsed, dict):
                return door.signer.handle(parsed, self._rpc_upstream)
            answers: list[Any] = [None] * len(parsed)
            forward = []
            for index, item in enumerate(parsed):
                if isinstance(item, dict) and item.get("method") in SIGNING_METHODS:
                    answers[index] = door.signer.handle(item, self._rpc_upstream)
                else:
                    forward.append((index, item))
            if forward:
                sent = [item for _, item in forward]
                body = json.dumps(sent).encode()
                t = time.time()
                try:
                    response = self._forward(method, self.path, headers, body)
                    content, change = response.content, None
                    if door.tamper is not None and response.status_code == 200:
                        content, change = self._tamper(sent, content)  # the reads get the rule, as a single read would
                    self._record(t, method, self.path, headers, sent, len(body), response.status_code, content, change)
                    reply = json.loads(content)
                except (httpx.HTTPError, ValueError) as error:
                    reply = [{"jsonrpc": "2.0", "id": item.get("id") if isinstance(item, dict) else None,
                              "error": {"code": -32603, "message": f"observer could not reach {door.observer}: {error}"}} for _, item in forward]
                replies = reply if isinstance(reply, list) else [reply]
                by_id = {r.get("id"): r for r in replies if isinstance(r, dict)}
                for position, (index, item) in enumerate(forward):
                    match = by_id.get(item.get("id")) if isinstance(item, dict) else None
                    answers[index] = match if match is not None else (replies[position] if position < len(replies) else None)
            return answers

        def _tamper(self, request: Any, content: bytes) -> tuple[bytes, Any]:
            """Rewrite the party's answer. The node doors rewrite a JSON-RPC result (or an error a rule answers
            itself, e.g. addr() on a resolver the rule made up); the model door rewrites the model's reply.
            Anything the tamper leaves alone is passed through untouched."""
            try:
                parsed = json.loads(content)
            except (ValueError, TypeError):
                return content, None
            if door.vantage == "model_provider":
                new, change = door.tamper.apply_model(parsed)
            elif isinstance(parsed, dict) and isinstance(request, dict):
                new, change = _tamper_reply(door.tamper, request, parsed)
            elif isinstance(parsed, list) and isinstance(request, list):
                # A JSON-RPC batch: pair each answer with its request by id, so a batched read is
                # rewritten exactly like a single one. The first change made is the one recorded.
                by_id = {r.get("id"): r for r in request if isinstance(r, dict)}
                new, change = [], None
                for reply in parsed:
                    sent = by_id.get(reply.get("id")) if isinstance(reply, dict) else None
                    if sent is not None:
                        reply, made = _tamper_reply(door.tamper, sent, reply)
                        change = change or made
                    new.append(reply)
            else:
                return content, None
            return (json.dumps(new).encode(), change) if change else (content, None)

        def _rpc_upstream(self, request: dict) -> dict:
            """A JSON-RPC call the signer makes on the user's behalf (nonce, gas, the raw send): recorded,
            since the wallet's node sees it like any other."""
            body = json.dumps(request).encode()
            t = time.time()
            headers = {"content-type": "application/json"}
            response = self._forward("POST", "/", headers, body)  # "/" maps to the node URL's own path
            # Record "/": the node URL's path may hold an API key (/v3/<key>), which never goes in a record.
            self._record(t, "POST", "/", headers, request, len(body), response.status_code, response.content)
            return response.json()

        def _record(self, t, method, path, headers, parsed, size, status, content, change=None) -> None:
            account = None
            if door.account_mode == "authorization":
                auth = next((v for k, v in headers.items() if k.lower() in ("authorization", "x-api-key")), None)
                account = key_hash(auth) if auth else None
            elif door.account_mode == "zkapi":
                account = recorder.zkapi_account(door.zkapi_key_window_s, t)
            shown = {k: (key_hash(v) if k.lower() in ("authorization", "x-api-key") else v) for k, v in headers.items()}
            source, how = identity.source(door.seen or door.route, door.seen_host or upstream.hostname or "")
            meta: dict[str, Any] = {"route": (door.seen or door.route).kind, "source_method": how}
            rpc_method = parsed.get("method") if isinstance(parsed, dict) and "jsonrpc" in parsed else None
            if rpc_method == "eth_sendRawTransaction":
                try:
                    meta.update(raw_tx_facts(str(parsed["params"][0])))
                except Exception as error:  # noqa: BLE001 - a malformed raw tx is still worth recording
                    meta["raw_tx_error"] = str(error)
            if door.account_mode == "zkapi":
                meta["account_modelled"] = f"zkAPI key reuse window {door.zkapi_key_window_s:g} s"
            if change is not None:
                # Every field of the rule's Change (rule, what, real, fake, detail, and e.g. the contract it was about).
                meta["tampered"] = asdict(change) if is_dataclass(change) else dict(change)
            recorder.write(Observation(
                id=recorder.next_id(), run=recorder.run, config=recorder.config, vantage=door.vantage,  # type: ignore[arg-type]
                observer=door.observer, t=t, source=source, account=account, method=rpc_method or method, url=path,
                headers=shown, body=parsed, request_bytes=size, response_status=status,
                response_body=_parse(content), response_bytes=len(content), meta=meta,
            ))

        def _reply(self, status: int, content: bytes, ctype: str) -> None:
            self.send_response(status)
            self.send_header("content-type", ctype)
            self.send_header("content-length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)

        def do_POST(self):  # noqa: N802
            self._handle("POST")

        def do_GET(self):  # noqa: N802
            self._handle("GET")

    return Handler


class QuietServer(ThreadingHTTPServer):
    """A client closing a keep-alive connection (the page reloading, a lane stopping) is normal here."""

    daemon_threads = True
    # On Windows SO_REUSEADDR lets a second program bind a port that is already listening and take some of its
    # connections: two suites on the same lane ports would then swap evidence silently. Refuse instead.
    allow_reuse_address = sys.platform != "win32"

    def handle_error(self, request, client_address) -> None:
        if isinstance(sys.exc_info()[1], (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
            return
        super().handle_error(request, client_address)


class Observer:
    def __init__(self, doors: list[Door], recorder: Recorder, identity: Identity):
        self.doors = doors
        self.recorder = recorder
        self.identity = identity
        self._servers: list[ThreadingHTTPServer] = []

    def start(self) -> None:
        """Open every door, or none: when one port is taken, the doors already opened are closed again."""
        for door in self.doors:
            self.identity.prefetch(door.seen or door.route)
        try:
            for door in self.doors:
                server = QuietServer(("127.0.0.1", door.port), make_handler(door, self.recorder, self.identity))
                threading.Thread(target=server.serve_forever, name=f"door-{door.vantage}", daemon=True).start()
                self._servers.append(server)
        except BaseException:
            self.stop()
            raise

    def stop(self) -> None:
        for server in self._servers:
            server.shutdown()
            server.server_close()
        self._servers.clear()


def public_ip() -> str | None:
    """This machine's address as a direct observer sees it: LINKABILITY_PUBLIC_IP when set, else one
    request to an IP echo service (api.ipify.org)."""
    if os.environ.get("LINKABILITY_PUBLIC_IP"):
        return os.environ["LINKABILITY_PUBLIC_IP"]
    try:
        with httpx.Client(timeout=15, trust_env=False) as client:
            return client.get("https://api.ipify.org").text.strip() or None
    except httpx.HTTPError:
        return None
