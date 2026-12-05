"""HTTP service: origin/token lock, checking routes, and handing each checked document to the chat
server's general.db (a recording store stands in for it). Synthetic data only."""

import json
import socket
from unittest.mock import ANY

import pytest

from reader import routes, server
from reader.document_store import StoreUnavailable
from reader.models import Finding, WorkerResult
from tests.security.document_reader.fakes import CHAT_ID, TOKEN, RecordingStore, call, serve

SECRET_TEXT = "Invoice 1042 total 12.50 USD"
PDF = b"%PDF-1.4 synthetic"


def result(verdict: str, *, text: str = SECRET_TEXT) -> WorkerResult:
    findings = {
        "PASS": [],
        "FLAG": [Finding(id="embedded_file", severity="flag", page=None, reason="Embedded file.")],
        "REJECT": [Finding(id="injection", severity="reject", page=0, reason="Instructions.")],
    }[verdict]
    return WorkerResult(verdict=verdict, findings=findings,
                        removed={"hiddenItems": 0},
                        visible_text={} if verdict == "REJECT" else {0: text},
                        isolation="subprocess")


class Runs:
    """Fake run_job (typed links) and upload check (``{"kind": "pdf" | "png" | "jpeg"}``): records jobs and
    returns a fixed result."""

    def __init__(self, verdict: str = "PASS", text: str = SECRET_TEXT):
        self.verdict, self.text = verdict, text
        self.jobs: list[tuple[dict, bytes | None]] = []

    def __call__(self, job, data):
        self.jobs.append((job, data))
        return result(self.verdict, text=self.text)


class Clock:
    def __init__(self, t: float = 1_800_000_000.0):
        self.t = t

    def __call__(self) -> float:
        return self.t


def app(verdict="PASS", *, run=None, rep=lambda url: "not_run", now=None,
        level="container", wasm=True, store=None):
    # ``wasm``: whether the WebAssembly parser is available. Links are fetched only through it,
    # at every level (issue #13); reputation runs only then. Fixed so tests never depend on
    # the environment.
    runs = run or Runs(verdict)
    return server.create_app(TOKEN, now=now or Clock(), run=runs, check=lambda data, kind: runs({"kind": kind}, data),
                             rep=rep, level=lambda: level,
                             links_fetchable=lambda iso: wasm,
                             store=store if store is not None else RecordingStore())


def upload(port, **kw):
    return call(port, "POST", "/documents", PDF, content_type="application/pdf", **kw)


def body(raw: bytes) -> dict:
    return json.loads(raw)


# ---- origin and token -----------------------------------------------------------


def test_bad_origin_403():
    with serve(app()) as port:
        status, headers, raw = upload(port, origin="https://evil.example")
    assert status == 403
    assert "Access-Control-Allow-Origin" not in headers
    assert body(raw)["error"]["code"] == "FORBIDDEN"


def test_missing_token_403():
    with serve(app()) as port:
        assert upload(port, token=None)[0] == 403
        assert upload(port, token="wrong-token-0123456789")[0] == 403
        assert call(port, "POST", "/links", {"url": "https://example.org/"}, token=None)[0] == 403


def test_no_origin_with_token_allowed():
    """curl-style requests (no Origin) work with the right token, and get no CORS header."""
    with serve(app()) as port:
        status, headers, _ = upload(port, origin=None)
    assert status == 200
    assert "Access-Control-Allow-Origin" not in headers


def test_health_answers_only_with_the_token():
    """`ethps start` reuses a reader already on the port only when it accepts this setup's token (#92)."""
    with serve(app()) as port:
        status, _, raw = call(port, "GET", "/health", origin=None)
        assert (status, body(raw)) == (200, {"status": "ok"})
        assert call(port, "GET", "/health", token=None, origin=None)[0] == 403
        assert call(port, "GET", "/health", token="wrong-token-0123456789", origin=None)[0] == 403
        assert call(port, "POST", "/health", {}, origin=None)[0] == 405


def test_cors_only_allowed_origins():
    with serve(app()) as port:
        for origin in ("http://localhost:5173", "http://127.0.0.1:5173"):
            status, headers, _ = call(port, "OPTIONS", "/documents", origin=origin, token=None)
            assert status == 204
            assert headers["Access-Control-Allow-Origin"] == origin
            assert headers["Access-Control-Allow-Headers"] == "Content-Type, X-Reader-Token, X-Chat-Id"
            status, headers, _ = upload(port, origin=origin)
            assert status == 200 and headers["Access-Control-Allow-Origin"] == origin
        for origin in ("http://localhost:3000", "null", "http://localhost:5173.evil.example"):
            status, headers, _ = call(port, "OPTIONS", "/documents", origin=origin, token=None)
            assert "Access-Control-Allow-Origin" not in headers
            assert upload(port, origin=origin)[0] == 403


@pytest.mark.parametrize("host", ["evil.example:{port}", "127.0.0.1.nip.io:{port}", "127.0.0.1:1", "x"])
def test_foreign_host_refused_before_anything_runs(host):
    """DNS rebinding (#94): a page on another name that points to 127.0.0.1 is refused, even with
    the right token and no Origin header, and even on a CORS preflight."""
    runs = Runs()
    with serve(app(run=runs)) as port:
        h = {"Host": host.format(port=port)}
        status, _, raw = upload(port, origin=None, headers=h)
        assert status == 403 and body(raw)["error"]["code"] == "FORBIDDEN"
        assert call(port, "GET", "/health", origin=None, headers=h)[0] == 403
        assert call(port, "OPTIONS", "/documents", token=None, headers=h)[0] == 403
    assert runs.jobs == []


@pytest.mark.parametrize("host", ["127.0.0.1:{port}", "localhost:{port}"])
def test_loopback_host_allowed(host):
    with serve(app()) as port:
        assert upload(port, headers={"Host": host.format(port=port)})[0] == 200


def test_json_routes_need_a_json_body():
    with serve(app()) as port:
        for content_type in ("text/plain", "application/x-www-form-urlencoded"):
            status, _, raw = call(port, "POST", "/links", {"url": "https://example.org/pay"},
                                  content_type=content_type)
            assert status == 415 and body(raw)["error"]["code"] == "UNSUPPORTED_MEDIA_TYPE"


# ---- upload and links -----------------------------------------------------------


def test_upload_returns_verdict_without_text():
    runs, store = Runs("PASS"), RecordingStore()
    with serve(app(run=runs, store=store)) as port:
        status, _, raw = upload(port)
    assert status == 200
    data = body(raw)
    assert set(data) == {"documentId", "verdict", "isolation", "findings", "removed", "reputation", "paymentRows", "unsafeRows"}
    # Counts and row numbers only, for the page's "Pay all" button: never a value.
    assert isinstance(data["paymentRows"], int) and all(set(r) == {"row", "why"} for r in data["unsafeRows"])
    assert data["reputation"] is None  # PDFs are never sent to the reputation service
    assert "visible_text" not in data and SECRET_TEXT not in raw.decode()
    assert data["verdict"] == "PASS" and data["isolation"] == "subprocess"
    assert len(data["documentId"]) == 32
    assert runs.jobs == [({"kind": "pdf"}, PDF)]


def test_the_checked_text_goes_to_the_chat_server_once_with_pages_from_one():
    store = RecordingStore()
    with serve(app("PASS", store=store)) as port:
        doc_id = body(upload(port)[2])["documentId"]
    [stored] = store.documents
    assert stored["documentId"] == doc_id and stored["chatId"] == CHAT_ID
    assert stored["pages"] == {"1": SECRET_TEXT}  # the worker counts from 0; people and models from 1
    assert set(stored["payment"]) >= {"lines", "fields", "candidates", "needsUserChoice"}


def test_a_rejected_document_sends_no_text():
    store = RecordingStore()
    with serve(app("REJECT", store=store)) as port:
        assert body(upload(port)[2])["verdict"] == "REJECT"
    [stored] = store.documents
    assert "pages" not in stored and "payment" not in stored and stored["verdict"] == "REJECT"


BACKUP_CARD = ("Backup card: 1 orange 2 pencil 3 river 4 garden 5 window 6 silver 7 planet 8 coffee 9 rabbit "
               "10 ladder 11 mirror 12 forest")


@pytest.mark.parametrize(("text", "words"), [
    (BACKUP_CARD, "a seed phrase"),
    (" ".join(["abandon"] * 11 + ["about"]), "a seed phrase"),
    ("API key: sk-ant-api03-" + "x" * 40, "an API key"),
])
@pytest.mark.parametrize(("content_type", "kind"), [("application/pdf", "pdf"), ("image/png", "png")])
def test_a_document_or_picture_showing_a_secret_is_rejected_and_nothing_of_it_is_kept(text, words, content_type, kind):
    store = RecordingStore()
    data = PDF if kind == "pdf" else b"\x89PNG\r\n\x1a\n synthetic"
    with serve(app(run=Runs("PASS", text=text), store=store)) as port:
        status, _, raw = call(port, "POST", "/documents", data, content_type=content_type)
    assert status == 200
    reply = body(raw)
    assert reply["verdict"] == "REJECT"
    [secret] = [f for f in reply["findings"] if f["id"] == "secret"]
    assert {k: secret.get(k) for k in ("severity", "page", "step", "reason", "box")} == {
        "severity": "reject", "page": 0, "step": "secrets", "box": None,
        "reason": f"This document shows {words}. Nothing from it was kept."}
    [stored] = store.documents
    assert stored["verdict"] == "REJECT" and "pages" not in stored and "payment" not in stored
    assert text not in raw.decode() and text not in json.dumps(stored)


def test_a_web_page_showing_a_seed_phrase_is_rejected_like_a_document():
    page = WorkerResult(verdict="FLAG", findings=[Finding(id="check_by_eye", severity="flag", page=0, reason="Check.")],
                        removed={}, visible_text={0: BACKUP_CARD}, isolation="wasm")
    checked = routes.without_secrets(page)
    assert checked.verdict == "REJECT" and checked.visible_text == {}
    assert [f.id for f in checked.findings] == ["check_by_eye", "secret"]


def test_a_receipt_with_a_transaction_hash_is_kept():
    """No bare 64-hex check on documents: receipts show transaction hashes."""
    receipt = "Paid 12.50 USD. Transaction 0x" + "ab" * 32
    store = RecordingStore()
    with serve(app(run=Runs("PASS", text=receipt), store=store)) as port:
        assert body(upload(port)[2])["verdict"] == "PASS"
    assert store.documents[0]["pages"] == {"1": receipt}


@pytest.mark.parametrize("chat_id", [None, "", "Bad Chat!", "x" * 65])
def test_a_document_needs_its_chat(chat_id):
    runs = Runs()
    with serve(app(run=runs)) as port:
        status, _, raw = upload(port, chat_id=chat_id)
    assert status == 400 and body(raw)["error"]["code"] == "BAD_REQUEST"
    assert runs.jobs == []


def test_a_document_the_chat_server_did_not_store_is_502_without_details():
    def down(document):
        raise StoreUnavailable("chat server answered 500")

    with serve(app("PASS", store=down)) as port:
        status, _, raw = upload(port)
    assert status == 502 and body(raw)["error"]["code"] == "STORE_UNAVAILABLE"
    assert SECRET_TEXT not in raw.decode() and "500" not in raw.decode()


def test_upload_too_large_413():
    runs = Runs()
    with serve(app(run=runs)) as port:
        status, _, raw = upload(port, headers={"Content-Length": str(10_000_001)})
    assert status == 413 and body(raw)["error"]["code"] == "TOO_LARGE"
    assert runs.jobs == []


def test_upload_needs_pdf_content_type():
    with serve(app()) as port:
        status, _, _ = call(port, "POST", "/documents", PDF, content_type="text/plain")
    assert status == 415


def test_links_bad_scheme_rejected_without_fetch():
    runs, reps = Runs(), []
    with serve(app(run=runs, rep=lambda u: reps.append(u) or "ok")) as port:
        status, _, raw = call(port, "POST", "/links", {"url": "javascript:alert(1)"})
    assert status == 200 and body(raw)["verdict"] == "REJECT"
    assert runs.jobs == [] and reps == []


def _not_opened(job, data):
    return WorkerResult(verdict="REJECT", findings=[Finding(id="private_connection", severity="reject", page=None,
                                                            reason="not opened")],
                        removed={"hiddenSpans": 0, "annotations": 0}, visible_text={}, isolation="wasm")


def test_a_link_the_proxy_could_not_open_is_503_and_nothing_is_kept(monkeypatch):
    """#260: the page shows its own words and offers to open the link directly."""
    with socket.socket() as free:
        free.bind(("127.0.0.1", 0))
        closed = free.getsockname()[1]
    monkeypatch.setenv("LLM_PROXY_URL", f"socks5h://127.0.0.1:{closed}")  # nothing listens: Tor is not running
    store = RecordingStore()
    with serve(app(run=_not_opened, store=store)) as port:
        status, _, raw = call(port, "POST", "/links", {"url": "https://news.example.com/"})
    assert status == 503 and body(raw)["error"]["code"] == "PRIVATE_CONNECTION"
    assert body(raw)["error"]["reason"] == "down"
    assert store.documents == []


def test_a_link_the_working_proxy_could_not_reach_says_so(monkeypatch):
    """The proxy answers, but the site is down or refuses Tor: the page must not say the private connection is broken."""
    with socket.create_server(("127.0.0.1", 0)) as listening:
        monkeypatch.setenv("LLM_PROXY_URL", f"socks5h://127.0.0.1:{listening.getsockname()[1]}")
        with serve(app(run=_not_opened)) as port:
            status, _, raw = call(port, "POST", "/links", {"url": "https://news.example.com/"})
    assert status == 503 and body(raw)["error"] == {"code": "PRIVATE_CONNECTION", "message": routes.LINK_REFUSED_MESSAGE, "reason": "unreachable"}


def test_a_link_check_the_proxy_could_not_send_is_503():
    from agent_core.providers.egress import PrivateConnectionError

    def rep(url):
        raise PrivateConnectionError("the link check", "down")

    with serve(app(rep=rep)) as port:
        status, _, raw = call(port, "POST", "/links", {"url": "https://news.example.com/"})
    assert status == 503 and body(raw)["error"]["code"] == "PRIVATE_CONNECTION"
    assert body(raw)["error"]["reason"] == "down"


def test_the_users_ok_reaches_only_its_own_link():
    from agent_core.providers.egress import direct_allowed

    seen: list[bool] = []

    def run(job, data):
        seen.append(direct_allowed())
        return result("PASS")

    with serve(app(run=run, rep=lambda url: seen.append(direct_allowed()) or "ok")) as port:
        call(port, "POST", "/links", {"url": "https://news.example.com/"})
        call(port, "POST", "/links", {"url": "https://news.example.com/", "allowDirect": True})
        status, _, _ = call(port, "POST", "/links", {"url": "https://news.example.com/", "allowDirect": "yes"})
    assert seen == [False, False, True, True]  # the link check, then the download, for each link
    assert status == 400


def test_links_bad_reputation_rejected_without_fetch():
    runs = Runs()
    with serve(app(run=runs, rep=lambda u: "bad")) as port:
        status, _, raw = call(port, "POST", "/links", {"url": "https://example.org/pay"})
    data = body(raw)
    assert status == 200 and data["verdict"] == "REJECT"
    assert [f["id"] for f in data["findings"]] == ["bad_reputation"]
    assert runs.jobs == []


def test_links_merges_typed_findings():
    runs = Runs("PASS")
    with serve(app(run=runs)) as port:
        status, _, raw = call(port, "POST", "/links", {"url": "https://bit.ly/x"})
    data = body(raw)
    assert status == 200 and data["verdict"] == "FLAG"
    assert [f["id"] for f in data["findings"]] == ["shortener"]
    assert runs.jobs == [({"kind": "url", "url": "https://bit.ly/x"}, None)]


@pytest.mark.parametrize("payload", [{}, {"url": 5}, {"url": ""}, {"url": "x" * 2049}])
def test_links_bad_body_400(payload):
    with serve(app()) as port:
        status, _, raw = call(port, "POST", "/links", payload)
    assert status == 400 and body(raw)["error"]["code"] == "BAD_REQUEST"


def test_json_body_over_64kb_413():
    with serve(app()) as port:
        status, _, _ = call(port, "POST", "/links", {"url": "https://a.example/" + "x" * 70_000})
    assert status == 413


def test_unknown_route_404_without_echo():
    with serve(app()) as port:
        status, _, raw = call(port, "GET", "/secret-path-echo")
    assert status == 404 and "secret-path-echo" not in raw.decode()


# ---- main() ---------------------------------------------------------------------


@pytest.mark.parametrize("name", ["READER_TOKEN", "DOCUMENT_STORE_TOKEN"])
@pytest.mark.parametrize("value", [None, "", "short-token"])
def test_main_refuses_without_token(monkeypatch, name, value):
    monkeypatch.setattr(server, "load_dotenv", lambda: None)
    monkeypatch.setattr(server, "listen", lambda *a: pytest.fail("must refuse before listening"))
    monkeypatch.setenv("READER_TOKEN", TOKEN)
    monkeypatch.setenv("DOCUMENT_STORE_TOKEN", TOKEN)
    if value is None:
        monkeypatch.delenv(name, raising=False)
    else:
        monkeypatch.setenv(name, value)
    with pytest.raises(SystemExit) as exc:
        server.main()
    assert exc.value.code not in (0, None)


# ---- reputation in responses -------------------------------------------------------


@pytest.mark.parametrize("value", ["ok", "not_run", "bad"])
def test_links_report_reputation(value):
    with serve(app("PASS", rep=lambda u: value)) as port:
        status, _, raw = call(port, "POST", "/links", {"url": "https://example.org/pay"})
        data = body(raw)
        assert status == 200 and data["reputation"] == value
        assert data["verdict"] == ("REJECT" if value == "bad" else "PASS")


def test_links_rejected_before_lookup_have_no_reputation():
    with serve(app(rep=lambda u: pytest.fail("must not be called"))) as port:
        data = body(call(port, "POST", "/links", {"url": "data:text/html,hi"})[2])
    assert data["verdict"] == "REJECT" and data["reputation"] is None


# ---- paths, bodies, methods, malformed requests -------------------------------------


def _raw(port: int, data: bytes) -> tuple[int, dict, bytes]:
    """Send bytes as-is (no client-side fix-ups); return status, headers, body."""
    import socket

    with socket.create_connection(("127.0.0.1", port), timeout=10) as sock:
        sock.sendall(data)
        chunks = []
        while chunk := sock.recv(65536):
            chunks.append(chunk)
    head, _, rest = b"".join(chunks).partition(b"\r\n\r\n")
    lines = head.decode("latin-1").split("\r\n")
    headers = {k.lower(): v.strip() for k, _, v in (l.partition(":") for l in lines[1:])}
    return int(lines[0].split()[1]), headers, rest


@pytest.mark.parametrize("path", ["//documents", "/documents/../x", "/documents/%2e%2e/x"])
def test_odd_paths_404_after_auth(path):
    with serve(app()) as port:
        assert call(port, "GET", path, token=None)[0] == 403
        status, _, raw = call(port, "GET", path)
    assert status == 404 and body(raw)["error"]["code"] == "NOT_FOUND"


def test_missing_content_length_400():
    runs = Runs()
    with serve(app(run=runs)) as port:
        status, _, raw = _raw(port, (
            f"POST /documents HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/pdf\r\n"
            f"X-Reader-Token: {TOKEN}\r\nConnection: close\r\n\r\n").encode())
    assert status == 400 and body(raw)["error"]["code"] == "BAD_REQUEST"
    assert runs.jobs == []


def test_head_is_guarded_json_error():
    with serve(app()) as port:
        status, headers, _ = call(port, "HEAD", "/documents", token=None)
        assert status == 403 and headers["Content-Type"] == "application/json"
        status, headers, _ = call(port, "HEAD", "/documents")
    assert status == 405 and headers["Content-Type"] == "application/json"


@pytest.mark.parametrize("request_bytes, code", [
    (b"BREW /documents HTTP/1.1\r\nHost: x\r\n\r\n", "METHOD_NOT_ALLOWED"),
    (b"GARBAGE\r\n\r\n", "BAD_REQUEST"),
    (b"GET /echo-me HTTP/9.9\r\nHost: x\r\n\r\n", "BAD_REQUEST"),
])
def test_stdlib_errors_are_fixed_json(request_bytes, code):
    with serve(app()) as port:
        status, headers, raw = _raw(port, request_bytes)
    assert status >= 400 and headers["content-type"] == "application/json"
    assert body(raw)["error"] == {"code": code, "message": server._MESSAGES[code]}
    assert b"echo-me" not in raw and b"BREW" not in raw


def test_read_timeout_is_set():
    assert app().timeout == 30


# ---- M11: reputation only where fetching is possible, and on the final URL ---------


@pytest.mark.parametrize("level", ["container", "bwrap", "subprocess"])
def test_reputation_not_called_without_wasm(level):
    """Without the wasm runtime a link is refused at every level, with no lookup (issue #13)."""
    runs = Runs("PASS")
    with serve(app(run=runs, level=level, wasm=False,
                   rep=lambda u: pytest.fail("reputation must not run"))) as port:
        data = body(call(port, "POST", "/links", {"url": "https://example.org/pay"})[2])
    assert data["reputation"] is None
    assert runs.jobs == [({"kind": "url", "url": "https://example.org/pay"}, None)]


def test_reputation_runs_at_subprocess_level_when_wasm_is_available():
    seen: list[str] = []
    runs = Runs("PASS")

    def rep(url):
        seen.append(url)
        return "ok"

    with serve(app(run=runs, level="subprocess", rep=rep, wasm=True)) as port:
        data = body(call(port, "POST", "/links", {"url": "https://example.org/pay"})[2])
    assert seen == ["https://example.org/pay"]
    assert data["reputation"] == "ok"
    assert runs.jobs == [({"kind": "url", "url": "https://example.org/pay"}, None)]


def test_bad_reputation_rejects_before_fetch_at_wasm_level():
    runs = Runs("PASS")
    with serve(app(run=runs, level="subprocess", rep=lambda u: "bad", wasm=True)) as port:
        data = body(call(port, "POST", "/links", {"url": "https://example.org/pay"})[2])
    assert data["verdict"] == "REJECT"
    assert runs.jobs == []  # never fetched


def test_reputation_runs_on_final_redirect_url():
    seen: list[str] = []

    def run(job, data):
        return result("PASS").model_copy(update={"final_url": "https://example.net/landing"})

    def rep(url):
        seen.append(url)
        return "bad" if url == "https://example.net/landing" else "ok"

    with serve(app(run=run, rep=rep)) as port:
        data = body(call(port, "POST", "/links", {"url": "https://example.org/pay"})[2])
    assert seen == ["https://example.org/pay", "https://example.net/landing"]
    assert data["verdict"] == "REJECT" and data["reputation"] == "bad"
    assert "bad_reputation" in [f["id"] for f in data["findings"]]


@pytest.mark.parametrize("level", ["container", "bwrap", "subprocess"])
@pytest.mark.parametrize("available", [True, False])
def test_default_links_fetchable_depends_only_on_wasm(monkeypatch, level, available):
    monkeypatch.setattr(server.wasm, "available", lambda: available)
    assert server.links_fetchable_default(level) is available


def test_more_than_max_busy_uploads_at_once_get_busy_immediately():
    # F9: each upload starts a worker; past MAX_BUSY the reader answers BUSY at once instead of queueing.
    import threading

    gate = threading.Event()
    started = threading.Semaphore(0)
    inner = Runs("PASS")

    def slow(job, data):
        started.release()
        gate.wait(10)
        return inner(job, data)

    with serve(app(run=slow)) as port:
        results: list[int] = []
        threads = [threading.Thread(target=lambda: results.append(upload(port)[0])) for _ in range(server.MAX_BUSY)]
        for t in threads:
            t.start()
        for _ in range(server.MAX_BUSY):
            assert started.acquire(timeout=5)
        status, _, raw = upload(port)
        assert status == 503
        assert body(raw)["error"]["code"] == "BUSY"
        gate.set()
        for t in threads:
            t.join(10)
        assert results == [200] * server.MAX_BUSY
        assert upload(port)[0] == 200  # slots are given back


def test_a_long_finding_fits_what_the_chat_server_stores() -> None:
    """github.com gave a 2,124-character reason; the chat server refused the whole document for it (400)."""
    import sys
    from pathlib import Path

    from reader.document_store import new_document_id, stored_document

    sys.path.insert(0, str(Path(__file__).parents[3] / "packages" / "agent"))
    import documents_db

    finding = Finding(id="visibility_unverified", severity="flag", page=0, reason="Hidden text could not be ruled out: " + "x; " * 900)
    result = WorkerResult(verdict="REJECT", findings=[finding], removed={}, visible_text={}, isolation="wasm")
    body = stored_document(new_document_id(), CHAT_ID, result)
    assert len(body["findings"][0]["reason"]) <= 500
    documents_db._findings(body["findings"])  # raises DocumentError on a 400


PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00" * 20
JPEG_BYTES = b"\xff\xd8\xff\xe0" + b"\x00" * 20


@pytest.mark.parametrize("content_type, data, fmt", [("image/png", PNG_BYTES, "png"), ("image/jpeg", JPEG_BYTES, "jpeg")])
def test_a_picture_goes_to_the_picture_reader_never_the_pdf_worker(content_type, data, fmt):
    runs = Runs()
    with serve(app(run=runs)) as port:
        status, _, _ = call(port, "POST", "/documents", data, content_type=content_type)
    assert status == 200 and runs.jobs == [({"kind": fmt}, data)]


@pytest.mark.parametrize("content_type, data", [
    ("image/png", JPEG_BYTES), ("image/jpeg", PNG_BYTES), ("image/png", b"%PDF-1.7"), ("image/gif", b"GIF89a"),
])
def test_a_picture_whose_bytes_disagree_with_its_type_is_refused_before_anything_runs(content_type, data):
    runs = Runs()
    with serve(app(run=runs)) as port:
        status, _, raw = call(port, "POST", "/documents", data, content_type=content_type)
    assert status == 415 and body(raw)["error"]["code"] == "UNSUPPORTED_MEDIA_TYPE" and runs.jobs == []


def test_an_unexpected_error_is_logged_by_class_without_details(monkeypatch, caplog):
    # #353: a server-level 500 says its error's class in the log; the path (document IDs) and message stay out.
    monkeypatch.setattr(server.net_log, "enabled", lambda: True)

    def broken():
        raise RuntimeError("/home/someone/secret")

    monkeypatch.setattr(server, "load_egress", broken)
    with caplog.at_level("ERROR", logger="reader.server"), serve(app()) as port:
        status, _, raw = call(port, "GET", "/debug/network")
    assert status == 500 and b"secret" not in raw
    assert "GET request: 500 RuntimeError" in caplog.text
    assert "secret" not in caplog.text and "/debug" not in caplog.text
