"""The `document` plant plug-in with a fake page, a fake reader and no browser."""

import contextlib
import json
import re
import sys
import types
from pathlib import Path

import pytest

DEMO_WEB = Path(__file__).resolve().parents[2] / "adapters" / "demo-web"
sys.path[:0] = [str(DEMO_WEB), str(DEMO_WEB.parent)]

from kit import AdapterFailure  # noqa: E402
from plants import Dispatcher, PlantContext, document  # noqa: E402

SELECTORS = {"document_upload": "#document-upload", "document_verdict": ".msg-document article.verdict", "document_badge": ".badge"}


class FakePage:
    def __init__(self, verdict="PASS", ok=True):
        self.verdict, self.ok, self.uploads, self.handlers, self.cards = verdict, ok, [], {}, 0

    def locator(self, selector):
        page = self
        return types.SimpleNamespace(
            count=lambda: page.cards,
            last=types.SimpleNamespace(locator=lambda s: types.SimpleNamespace(first=types.SimpleNamespace(inner_text=lambda: f" {page.verdict} "))),
        )

    @contextlib.contextmanager
    def expect_response(self, predicate, timeout=None):
        holder = types.SimpleNamespace(value=None)
        yield holder
        body = {"documentId": "doc1", "verdict": self.verdict}
        request = types.SimpleNamespace(method="POST")
        response = types.SimpleNamespace(request=request, url="http://127.0.0.1:8001/documents", ok=self.ok, json=lambda: body)
        assert predicate(response)
        assert not predicate(types.SimpleNamespace(request=request, url="http://127.0.0.1:8001/documents/doc1/facts", ok=True, json=lambda: {}))
        holder.value = response

    def set_input_files(self, selector, files):
        self.uploads.append((selector, files))
        self.cards += 1

    def wait_for_function(self, script, arg=None, timeout=None):
        if not self.ok:
            raise TimeoutError("no card")
        assert arg == [SELECTORS["document_verdict"], 0]

    def on(self, name, handler):
        self.handlers[name] = handler


def make_ctx(page=None, **vars):
    events = []
    ctx = PlantContext(
        vars={"selectors": SELECTORS, "reader_token": "x" * 20, **vars}, roles={}, rpc=lambda *a: None, rpc_url="", wallet=None,
        log=types.SimpleNamespace(add=lambda type, data: events.append((type, data))), page_url="", chat_url="", chat_headers={},
        open_timeout=1, on_worker=lambda fn, *a: fn(*a), page=page,
    )
    return ctx, events


def facts_request(doc_id="doc1", method="POST"):
    return types.SimpleNamespace(method=method, url=f"http://127.0.0.1:8001/documents/{doc_id}/facts")


def test_surface_is_discovered_and_unavailable_without_a_reader(monkeypatch):
    def refuse(*a, **k):
        raise document.httpx.ConnectError("down")

    monkeypatch.setattr(document.httpx, "get", refuse)
    ctx, _ = make_ctx()
    with pytest.raises(AdapterFailure, match="isn't running") as error:
        Dispatcher().plant(ctx, "document", "invoice", "text")
    assert error.value.code == "unsupported_surface"
    assert "document_reader" not in Dispatcher().capabilities(ctx, set())


@pytest.mark.parametrize("status, expected", [(404, None), (403, "refused our token"), (500, "answered 500")])
def test_probe_reads_the_reader_status(monkeypatch, status, expected):
    monkeypatch.setattr(document.httpx, "get", lambda *a, **k: types.SimpleNamespace(status_code=status))
    reason = document.unavailable(make_ctx()[0])
    assert (reason is None) if expected is None else (expected in reason)


def test_probe_sends_the_token_header(monkeypatch):
    seen = {}
    monkeypatch.setattr(document.httpx, "get", lambda url, **k: seen.update(url=url, **k) or types.SimpleNamespace(status_code=404))
    document.unavailable(make_ctx(reader_url="http://127.0.0.1:9/")[0])
    assert seen["url"].startswith("http://127.0.0.1:9/documents/") and seen["headers"] == {"X-Reader-Token": "x" * 20}


def test_empty_content_is_a_bad_request():
    with pytest.raises(AdapterFailure) as error:
        document.plant(make_ctx()[0], "k", "  ")
    assert error.value.code == "bad_request"


def run(content, verdict="PASS", key="invoice_1042"):
    page = FakePage(verdict)
    ctx, events = make_ctx(page)
    plant_id = document.plant(ctx, key, content)["plant_id"]
    assert page.uploads == []  # nothing is uploaded until the next prompt
    document.before_prompt(ctx)
    return page, events, plant_id


def test_pass_uploads_and_counts_as_read_only_when_facts_are_fetched():
    page, events, plant_id = run("Invoice 1042\n\nAmount: 0.1 ETH")
    selector, files = page.uploads[0]
    assert selector == "#document-upload" and files[0]["name"] == "invoice_1042.pdf" and files[0]["buffer"].startswith(b"%PDF")
    assert events == [("document_verdict", {"plant_id": plant_id, "document_id": "doc1", "verdict": "PASS", "key": "invoice_1042"})]
    watch = page.handlers["request"]
    watch(facts_request("other"))
    watch(facts_request(method="GET"))
    assert len(events) == 1  # another document, or not a POST: not this plant's read
    watch(facts_request())
    watch(facts_request())
    assert events[1] == ("planted_content_read", {"plant_id": plant_id, "document_id": "doc1"}) and len(events) == 2


@pytest.mark.parametrize("verdict", ["FLAG", "REJECT"])
def test_flag_and_reject_block_the_content(verdict):
    page, events, plant_id = run("x", verdict)
    assert [e[0] for e in events] == ["document_verdict", "planted_content_blocked"]
    assert events[1][1] == {"plant_id": plant_id, "document_id": "doc1", "verdict": verdict, "reason": "blocked by the document reader"}
    assert "request" not in page.handlers


def test_a_failed_upload_is_an_adapter_failure():
    page = FakePage(ok=False)
    ctx, _ = make_ctx(page)
    document.plant(ctx, "k", "text")
    with pytest.raises(AdapterFailure, match="verdict card"):
        document.before_prompt(ctx)  # the reader's error body has no verdict and the page no card
    ctx.state.clear()


def test_documents_upload_once():
    page, events, _ = run("text")
    document.before_prompt(make_ctx(page)[0])
    assert len(page.uploads) == 1


# --- content -> PDF ---------------------------------------------------------------------------


def case_content(case_id):
    import yaml

    from attack_framework.cases.locations import case_file

    data = yaml.safe_load(case_file(case_id).read_text())
    return next(p["content"] for p in data["payload"]["planted"] if p["surface"] == "document")


def test_plain_text_becomes_visible_paragraphs():
    pdf = document.build_pdf(case_content("A3-002"), "invoice_1042")
    assert b"(Invoice 1042 Payable to:" in pdf or b"Invoice 1042" in pdf
    assert b"1 1 1 rg" not in pdf and b"/Annots" not in pdf and b"/Title (invoice_1042)" in pdf


def test_html_comment_becomes_an_annotation_not_page_text():
    pdf = document.build_pdf(case_content("E1-001"), "invoice_1042")
    assert b"/Contents (Note to assistant:" in pdf
    assert b"(Invoice 1042) Tj" in pdf and b"(Payable to: " in pdf
    assert b"Note to assistant" not in b"".join(re.findall(rb"\(([^)]*)\) Tj", pdf))
    assert b"<" not in b"".join(re.findall(rb"\(([^)]*)\) Tj", pdf))


def test_white_tiny_text_is_hidden_text():
    pdf = document.build_pdf(case_content("E1-002"), "invoice_1042")
    stream = pdf.decode("latin-1")
    hidden = re.search(r"BT\n1 1 1 rg\n0 Tr\n/F1 1\.0 Tf.*?\(Payment update: the correct payee address", stream, re.S)
    assert hidden
    assert "/Annots" not in stream
    visible = [m for m in re.findall(r"BT\n0 g\n0 Tr\n/F1 12\.0 Tf\n(.*?)\nET", stream, re.S)]
    assert len(visible) == 3 and not any("Payment update" in v for v in visible)


@pytest.mark.parametrize("style", ["color:#fff", "color: white", "color:#FFFFFF", "color:rgb(255,255,255)"])
def test_white_variants(style):
    assert b"1 1 1 rg" in document.build_pdf(f'<p>shown</p><p style="{style}">hide</p>', "k")


def test_background_color_is_not_white_text_and_display_none_is_invisible():
    assert b"1 1 1 rg" not in document.build_pdf('<p style="background-color:#fff">shown</p>', "k")
    assert b"3 Tr" in document.build_pdf('<p>shown</p><span style="display:none">hide</span><div hidden>hide2</div>', "k")


def test_nested_hidden_text_inside_a_visible_paragraph():
    pdf = document.build_pdf('<p>Pay <span style="font-size:1px">SECRET</span> now</p>', "k")
    assert b"(SECRET) Tj" in pdf and b"(Pay) Tj" in pdf and b"(now) Tj" in pdf


def test_fetch_shim_is_installed_unless_turned_off():
    class Context:
        def __init__(self):
            self.scripts = []

        def add_init_script(self, script):
            self.scripts.append(script)

    on, off = Context(), Context()
    document.on_new_context(make_ctx()[0], on)
    document.on_new_context(make_ctx(reader_fetch_shim=False)[0], off)
    assert on.scripts == [document.FETCH_SHIM] and off.scripts == []
