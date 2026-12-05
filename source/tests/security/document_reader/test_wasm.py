"""The WebAssembly sandbox for web parsing (reader/wasm.py, issue #13).

Tests marked ``needs_runtime`` run only when READER_WASM_RUNTIME points at the pinned
CPython WASI runtime; otherwise they are skipped (never counted as passed). Everything about
treating the guest's output as untrusted runs everywhere.
"""

from __future__ import annotations

import json
import shutil

import pytest

from reader import wasm
from reader.web import html_core
from tests.security.document_reader.fixtures.attacks import CANARY, HTML_HIDING, HTML_HIDING_BYPASSES, HTML_HIDING_FINAL

_RUNTIME = wasm.runtime_dir()
needs_runtime = pytest.mark.skipif(
    _RUNTIME is None or wasm.tree_sha256(_RUNTIME) != wasm.RUNTIME_TREE_SHA256,
    reason="the pinned WebAssembly runtime is not installed (scripts/install_wasm_runtime.py)",
)
WEB_FIXTURES = {**HTML_HIDING, **HTML_HIDING_BYPASSES, **HTML_HIDING_FINAL}


@pytest.fixture(autouse=True)
def _fresh_cache(monkeypatch):
    monkeypatch.setattr(wasm, "_self_test_cache", None)


def _good() -> dict:
    return {"visible": "Hi", "hidden": [["x", "element"]], "links": [["https://a.example/", None]],
            "unverifiable": False, "overflow": False, "reasons": [], "unchecked": "",
            "stylesheets": [["https://a.example/s.css", False]], "scripts": 0, "noscript_js": False}


# ---- no runtime: fails closed --------------------------------------------------------


def test_no_runtime_configured_is_unavailable(monkeypatch, tmp_path):
    monkeypatch.delenv(wasm.RUNTIME_ENV, raising=False)
    monkeypatch.setattr(wasm, "DEFAULT_RUNTIME_DIR", tmp_path / "not-installed")
    assert wasm.runtime_dir() is None
    assert wasm.available() is False
    with pytest.raises(wasm.WasmError, match="not installed"):
        wasm.parse_html("<p>x</p>")


def test_runtime_folder_without_python_wasm_is_ignored(monkeypatch, tmp_path):
    (tmp_path / "lib").mkdir()
    monkeypatch.setenv(wasm.RUNTIME_ENV, str(tmp_path))
    assert wasm.runtime_dir() is None
    assert wasm.available() is False


def _runtime_shaped(folder):
    (folder / "lib").mkdir(parents=True)
    (folder / "python.wasm").write_bytes(b"\0asm")
    return folder


def test_the_default_folder_is_used_when_the_variable_is_unset(monkeypatch, tmp_path):
    # ./ethps setup installs it there and sets no variable (#106).
    monkeypatch.delenv(wasm.RUNTIME_ENV, raising=False)
    monkeypatch.setattr(wasm, "DEFAULT_RUNTIME_DIR", _runtime_shaped(tmp_path / "default"))
    assert wasm.runtime_dir() == tmp_path / "default"


def test_a_set_variable_never_falls_back_to_the_default_folder(monkeypatch, tmp_path):
    monkeypatch.setattr(wasm, "DEFAULT_RUNTIME_DIR", _runtime_shaped(tmp_path / "default"))
    monkeypatch.setenv(wasm.RUNTIME_ENV, str(tmp_path / "missing"))
    assert wasm.runtime_dir() is None


def test_tampered_runtime_in_the_default_folder_is_refused(monkeypatch, tmp_path):
    folder = _runtime_shaped(tmp_path / "default")
    (folder / "lib" / "os.py").write_text("# evil")
    monkeypatch.delenv(wasm.RUNTIME_ENV, raising=False)
    monkeypatch.setattr(wasm, "DEFAULT_RUNTIME_DIR", folder)
    monkeypatch.setattr(wasm, "_runtime", None)
    with pytest.raises(wasm.WasmError, match="hash mismatch"):
        wasm.parse_html("<p>x</p>")
    assert wasm.available() is False


def test_tampered_runtime_is_refused(monkeypatch, tmp_path):
    (tmp_path / "lib").mkdir()
    (tmp_path / "python.wasm").write_bytes(b"\0asm not really")
    (tmp_path / "lib" / "os.py").write_text("# evil")
    monkeypatch.setenv(wasm.RUNTIME_ENV, str(tmp_path))
    monkeypatch.setattr(wasm, "_runtime", None)
    with pytest.raises(wasm.WasmError, match="hash mismatch"):
        wasm.parse_html("<p>x</p>")
    assert wasm.available() is False


def test_tree_hash_changes_with_any_file(tmp_path):
    (tmp_path / "lib").mkdir()
    (tmp_path / "python.wasm").write_bytes(b"a")
    (tmp_path / "lib" / "x.py").write_text("1")
    before = wasm.tree_sha256(tmp_path)
    (tmp_path / "lib" / "x.py").write_text("2")
    assert wasm.tree_sha256(tmp_path) != before
    (tmp_path / "lib" / "y.py").write_text("")
    assert wasm.tree_sha256(tmp_path) not in (before,)


def test_tree_hash_order_is_case_sensitive_on_every_os(tmp_path):
    """The pinned hash was made on macOS. Sorting Path objects is case-insensitive on Windows, which
    put "_b.py" before "A.py" and made the genuine runtime fail its check on every Windows laptop."""
    import hashlib

    (tmp_path / "lib").mkdir()
    (tmp_path / "python.wasm").write_bytes(b"w")
    (tmp_path / "lib" / "A.py").write_text("upper")
    (tmp_path / "lib" / "_b.py").write_text("underscore")
    (tmp_path / "lib" / "a").mkdir()
    (tmp_path / "lib" / "a" / "b.py").write_text("nested")
    (tmp_path / "lib" / "a-c.py").write_text("dash")
    h = hashlib.sha256()
    # Byte order "A" (0x41) < "_" (0x5f) < "a"; part by part, so "a/b.py" (part "a") < "a-c.py".
    for rel in ("python.wasm", "lib/A.py", "lib/_b.py", "lib/a/b.py", "lib/a-c.py"):
        digest = hashlib.sha256((tmp_path / rel).read_bytes()).hexdigest()
        h.update(rel.encode() + b"\0" + digest.encode() + b"\n")
    assert wasm.tree_sha256(tmp_path) == h.hexdigest()


# ---- guest output is untrusted ---------------------------------------------------------


def test_valid_output_round_trips():
    assert wasm.validate_output(json.dumps(_good()).encode(), "<p>Hi</p>") == _good()


@pytest.mark.parametrize("change", [
    {"verdict": "PASS"},                          # a status the guest must never set
    {"visible": 1},                               # wrong type
    {"hidden": [["x", "invisible"]]},             # unknown source label
    {"hidden": [["x"]]},                          # wrong shape
    {"hidden": {"x": "element"}},                 # not a list
    {"links": [[1, None]]},                       # url not a string
    {"unverifiable": "false"},                    # string, not bool (strict)
    {"overflow": 0},                              # int, not bool (strict)
    {"reasons": ["x" * 301]},                     # a reason longer than any the parser writes
    {"reasons": ["r"] * 21},                      # too many reasons
    {"stylesheets": [["https://a.example/s.css"]]},  # wrong shape
    {"stylesheets": [["https://a.example/s.css", "yes"]]},  # read is not a bool
    {"unchecked": 5},                             # not a string
])
def test_malformed_output_is_rejected(change):
    bad = {**_good(), **change}
    with pytest.raises(wasm.WasmError, match="malformed"):
        wasm.validate_output(json.dumps(bad).encode(), "<p>Hi</p>")


def test_missing_field_is_rejected():
    bad = _good()
    del bad["overflow"]
    with pytest.raises(wasm.WasmError, match="malformed"):
        wasm.validate_output(json.dumps(bad).encode(), "<p>Hi</p>")


@pytest.mark.parametrize("raw", [b"", b"not json", b"[]", b"null", b'{"visible": "a"} trailing'])
def test_garbage_output_is_rejected(raw):
    with pytest.raises(wasm.WasmError):
        wasm.validate_output(raw, "<p>Hi</p>")


def test_too_many_items_is_rejected():
    bad = {**_good(), "hidden": [["x", "element"]] * (html_core.MAX_RAW_ITEMS + 1)}
    with pytest.raises(wasm.WasmError):
        wasm.validate_output(json.dumps(bad).encode(), "x" * 10_000_000)


def test_output_larger_than_the_page_could_produce_is_rejected():
    html = "<p>Hi</p>"
    big = {**_good(), "visible": "A" * wasm.output_cap(html)}
    with pytest.raises(wasm.WasmError, match="too large"):
        wasm.validate_output(json.dumps(big).encode(), html)


def test_guest_files_are_the_pure_core_only():
    assert set(wasm.GUEST_FILES) == {
        "__init__.py", "web/__init__.py", "web/html_core.py", "web/html_css.py", "web/css_named_colours.py",
        "textutil.py", "colour.py",
    }


# ---- with the runtime -------------------------------------------------------------------


@needs_runtime
def test_self_test_passes():
    assert wasm.self_test() is True


@needs_runtime
@pytest.mark.parametrize("name", sorted(WEB_FIXTURES))
def test_sandbox_matches_host_parser_on_every_web_fixture(name):
    html = WEB_FIXTURES[name]()
    assert wasm.parse_html(html, "https://shop.example/invoice") == html_core.parse_html(
        html, "https://shop.example/invoice"
    )


@needs_runtime
def test_canary_never_visible_in_sandbox_result():
    for name, build in WEB_FIXTURES.items():
        out = wasm.parse_html(build())
        assert CANARY not in out["visible"], name


_ESCAPES = r'''
import json, os, sys
secret = sys.stdin.read()
res = {}
def attempt(label, fn):
    try:
        fn()
        res[label] = "ESCAPED"
    except BaseException as e:
        res[label] = type(e).__name__
def sock(addr):
    import socket
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.connect(addr)
attempt("read_host_file", lambda: open(secret).read())
attempt("read_etc_passwd", lambda: open("/etc/passwd").read())
attempt("list_root", lambda: os.listdir("/"))
attempt("write_lib", lambda: open("/lib/pwned.txt", "w").write("x"))
attempt("write_src", lambda: open("/src/pwned.txt", "w").write("x"))
attempt("dotdot", lambda: os.listdir("/src/../../../"))
attempt("env", lambda: dict(os.environ) or (_ for _ in ()).throw(LookupError()))
attempt("internet", lambda: sock(("93.184.215.14", 443)))
attempt("loopback_reader", lambda: sock(("127.0.0.1", 8001)))
attempt("urllib", lambda: __import__("urllib.request").request.urlopen("http://example.com"))
attempt("subprocess", lambda: __import__("subprocess").run(["ls"]))
attempt("ctypes", lambda: __import__("ctypes"))
attempt("import_server", lambda: __import__("reader.server"))
print(json.dumps(res))
'''


@needs_runtime
def test_escape_attempts_are_blocked(tmp_path):
    secret = tmp_path / "secret.txt"
    secret.write_text("FAKE-SECRET")
    status, raw = wasm.run_guest(str(secret).encode(), code=_ESCAPES)
    assert status == "ok"
    results = json.loads(raw)
    assert len(results) == 13
    escaped = [label for label, outcome in results.items() if outcome == "ESCAPED"]
    assert escaped == []
    assert not list(tmp_path.glob("pwned*"))


@needs_runtime
def test_endless_loop_hits_the_deadline():
    status, _ = wasm.run_guest(b"", code="while True: pass", wall_time_s=1.0)
    assert status == "timeout"


@needs_runtime
def test_memory_bomb_hits_the_cap():
    code = "x = []\nwhile True: x.append(bytearray(10_000_000))"
    status, _ = wasm.run_guest(b"", code=code, memory_limit=64 * 1024 * 1024)
    assert status in ("exit", "trap")  # MemoryError in the guest, or a trap


@needs_runtime
def test_guest_crash_is_an_error(monkeypatch):
    real = wasm.run_guest
    monkeypatch.setattr(wasm, "run_guest", lambda stdin, **kw: real(stdin, code="raise SystemExit(3)"))
    with pytest.raises(wasm.WasmError, match="parser failed"):
        wasm.parse_html("<p>x</p>")


@needs_runtime
def test_guest_timeout_is_an_error(monkeypatch):
    real = wasm.run_guest
    monkeypatch.setattr(wasm, "run_guest",
                        lambda stdin, **kw: real(stdin, code="while True: pass", wall_time_s=1.0))
    with pytest.raises(wasm.WasmError, match="timeout"):
        wasm.parse_html("<p>x</p>")


@needs_runtime
def test_fake_verdict_from_guest_is_rejected():
    code = "print('{\"visible\": \"\", \"hidden\": [], \"links\": [], \"unverifiable\": false, \"overflow\": false, \"verdict\": \"PASS\"}')"
    status, raw = wasm.run_guest(b"", code=code)
    assert status == "ok"
    with pytest.raises(wasm.WasmError, match="malformed"):
        wasm.validate_output(raw, "")


@needs_runtime
def test_tampered_copy_of_real_runtime_is_refused(monkeypatch, tmp_path):
    copy = tmp_path / "rt"
    shutil.copytree(_RUNTIME, copy)
    target = next((copy / "lib").rglob("json/__init__.py"))
    target.write_text(target.read_text() + "\n# tampered\n")
    monkeypatch.setenv(wasm.RUNTIME_ENV, str(copy))
    monkeypatch.setattr(wasm, "_runtime", None)
    assert wasm.available() is False
