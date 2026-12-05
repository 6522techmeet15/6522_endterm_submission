import hashlib
import json
import sys
from pathlib import Path

import pytest

from agent_core import settings
from agent_core.providers.local_models import discovery, downloads, runtime
from agent_core.providers.local_models.discovery import LocalModel, find_models
from agent_core.providers.local_models.downloads import CatalogEntry, DownloadError, download
from agent_core.providers.local_models.runtime import Runtime, StartError

# --- discovery ---------------------------------------------------------------------------------


def _ollama_manifest(root: Path, rel: str, model_layer: bool = True) -> None:
    file = root / "manifests" / rel
    file.parent.mkdir(parents=True)
    media = "application/vnd.ollama.image.model" if model_layer else "something.else"
    layers = [{"mediaType": media, "size": 100}, {"mediaType": "x.template", "size": 5}]
    file.write_text(json.dumps({"layers": layers}))


@pytest.fixture
def machine(tmp_path, monkeypatch):
    home = tmp_path / "home"
    ollama = tmp_path / "ollama"
    monkeypatch.setattr(Path, "home", lambda: home)
    monkeypatch.setenv("OLLAMA_MODELS", str(ollama))

    _ollama_manifest(ollama, "registry.ollama.ai/library/qwen3/4b")
    _ollama_manifest(ollama, "registry.ollama.ai/someuser/tuned/latest")
    _ollama_manifest(ollama, "hf.co/org/repo/Q4_K_M")
    _ollama_manifest(ollama, "registry.ollama.ai/library/notamodel/latest", model_layer=False)
    (ollama / "manifests" / "broken").write_text("not json")

    lms = home / ".lmstudio" / "models" / "pub" / "repo"
    lms.mkdir(parents=True)
    for name in ["a.gguf", "big-00001-of-00002.gguf", "big-00002-of-00002.gguf", "mmproj-a.gguf"]:
        (lms / name).write_bytes(b"x")

    app = tmp_path / "app"
    app.mkdir()
    (app / "mine.gguf").write_bytes(b"xyz")
    return app


def test_find_models_without_consent_only_lists_our_folder(machine):
    assert find_models(machine, scan_other_apps=False) == [
        LocalModel("app", "mine.gguf", machine / "mine.gguf", 3)
    ]


def test_find_models_with_consent(machine):
    found = {(m.source, m.name) for m in find_models(machine, scan_other_apps=True)}
    assert found == {
        ("app", "mine.gguf"),
        ("ollama", "qwen3:4b"),
        ("ollama", "someuser/tuned:latest"),
        ("ollama", "hf.co/org/repo:Q4_K_M"),
        ("lmstudio", "a.gguf"),
        ("lmstudio", "big-00001-of-00002.gguf"),  # later shards and mmproj files are skipped
    }


def test_ollama_model_size_sums_layers(machine):
    qwen = next(m for m in find_models(machine, True) if m.name == "qwen3:4b")
    assert qwen.size_bytes == 105 and qwen.path is None


def test_linux_service_install_is_found(tmp_path, monkeypatch):
    service_dir = tmp_path / "usr-share-ollama"
    _ollama_manifest(service_dir, "registry.ollama.ai/library/llama3/8b")
    monkeypatch.setattr(Path, "home", lambda: tmp_path / "home")
    monkeypatch.delenv("OLLAMA_MODELS", raising=False)
    monkeypatch.setattr(discovery, "_LINUX_SERVICE_DIR", service_dir)

    monkeypatch.setattr(discovery.sys, "platform", "linux")
    assert [m.name for m in find_models(tmp_path / "app", True)] == ["llama3:8b"]

    monkeypatch.setattr(discovery.sys, "platform", "darwin")
    assert find_models(tmp_path / "app", True) == []


def test_missing_folders_find_nothing(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path / "nohome")
    monkeypatch.setenv("OLLAMA_MODELS", str(tmp_path / "none"))
    assert find_models(tmp_path / "nothing", scan_other_apps=True) == []


# --- downloads ---------------------------------------------------------------------------------

DATA = bytes(range(256)) * 40


def _entry(data: bytes = DATA) -> CatalogEntry:
    sha = hashlib.sha256(data).hexdigest()
    return CatalogEntry("t", "org/repo", "m.gguf", sha, len(data), 1)


class _FakeResponse:
    def __init__(self, body: bytes, status: int):
        self.body, self.status = body, status

    def read(self, n: int) -> bytes:
        chunk, self.body = self.body[:n], self.body[n:]
        return chunk

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _serve(monkeypatch, body: bytes, honour_range: bool = True) -> list:
    requests = []

    def urlopen(request, timeout):
        requests.append(request)
        start = request.get_header("Range")
        if start and honour_range:
            offset = int(start.removeprefix("bytes=").removesuffix("-"))
            return _FakeResponse(body[offset:], 206)
        return _FakeResponse(body, 200)

    monkeypatch.setattr(downloads.urllib.request, "urlopen", urlopen)
    return requests


def test_download_verifies_and_reports_progress(tmp_path, monkeypatch):
    _serve(monkeypatch, DATA)
    progress = []
    path = download(_entry(), tmp_path, lambda done, total: progress.append((done, total)))
    assert path.read_bytes() == DATA
    assert progress[-1] == (len(DATA), len(DATA))
    assert not (tmp_path / "m.gguf.part").exists()


def test_download_resumes_partial_file(tmp_path, monkeypatch):
    requests = _serve(monkeypatch, DATA)
    (tmp_path / "m.gguf.part").write_bytes(DATA[:1000])
    assert download(_entry(), tmp_path).read_bytes() == DATA
    assert requests[0].get_header("Range") == "bytes=1000-"


def test_download_restarts_when_server_ignores_range(tmp_path, monkeypatch):
    _serve(monkeypatch, DATA, honour_range=False)
    (tmp_path / "m.gguf.part").write_bytes(DATA[:1000])
    assert download(_entry(), tmp_path).read_bytes() == DATA


def test_download_rejects_wrong_hash_and_removes_partial(tmp_path, monkeypatch):
    _serve(monkeypatch, b"\0" * len(DATA))
    with pytest.raises(DownloadError):
        download(_entry(), tmp_path)
    assert not (tmp_path / "m.gguf").exists()
    assert not (tmp_path / "m.gguf.part").exists()


def test_download_skips_network_when_file_exists(tmp_path, monkeypatch):
    requests = _serve(monkeypatch, DATA)
    (tmp_path / "m.gguf").write_bytes(DATA)
    download(_entry(), tmp_path)
    assert requests == []


def test_catalog_urls_point_at_hugging_face():
    for entry in downloads.CATALOG:
        assert entry.url.startswith("https://huggingface.co/") and len(entry.sha256) == 64


# --- runtime -----------------------------------------------------------------------------------

# Stands in for llama-server: answers 200 on /health on the port it is given.
FAKE_SERVER = """
import sys, http.server
port = int(sys.argv[sys.argv.index("--port") + 1])
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200 if self.path == "/health" else 404); self.end_headers()
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", port), H).serve_forever()
"""


@pytest.fixture
def fake_llama(tmp_path, monkeypatch):
    script = tmp_path / "fake_server.py"
    script.write_text(FAKE_SERVER)
    real_spawn = runtime._spawn
    # Run the script with Python instead of the binary path the Runtime was given.
    monkeypatch.setattr(
        runtime, "_spawn", lambda args, **_: real_spawn([sys.executable, str(script), *args[1:]])
    )
    rt = Runtime(tmp_path / "llama-server", start_timeout=20)
    yield rt
    rt.shutdown()


def test_llama_server_starts_and_stops(fake_llama, tmp_path):
    model = LocalModel("app", "m.gguf", tmp_path / "m.gguf", 1)
    endpoint = fake_llama.ensure_running(model)
    assert endpoint.model == "m" and endpoint.api == "openai"
    assert endpoint.base_url.startswith("http://127.0.0.1:")
    proc = fake_llama._llama

    assert fake_llama.ensure_running(model) == endpoint  # same model: reused
    assert fake_llama._llama is proc

    fake_llama.shutdown()
    assert proc.poll() is not None


def test_switching_models_replaces_the_server(fake_llama, tmp_path):
    fake_llama.ensure_running(LocalModel("app", "a.gguf", tmp_path / "a.gguf", 1))
    first = fake_llama._llama
    fake_llama.ensure_running(LocalModel("lmstudio", "b.gguf", tmp_path / "b.gguf", 1))
    assert first.poll() is not None and fake_llama._llama is not first


def test_server_that_exits_early_raises(tmp_path, monkeypatch):
    real_spawn = runtime._spawn
    monkeypatch.setattr(
        runtime, "_spawn", lambda args, **_: real_spawn([sys.executable, "-c", "exit(3)"])
    )
    rt = Runtime(tmp_path / "llama-server", start_timeout=20)
    with pytest.raises(StartError, match="code 3"):
        rt.ensure_running(LocalModel("app", "m.gguf", tmp_path / "m.gguf", 1))


def test_running_ollama_is_used_and_never_stopped(tmp_path, monkeypatch):
    monkeypatch.setattr(runtime, "_healthy", lambda url: True)
    monkeypatch.setattr(runtime, "_spawn", lambda args, **_: pytest.fail("should not start Ollama"))
    rt = Runtime(tmp_path / "llama-server")
    endpoint = rt.ensure_running(LocalModel("ollama", "qwen3:4b", None, 1))
    assert endpoint == runtime.Endpoint("http://127.0.0.1:11434", "qwen3:4b", "ollama")
    assert rt._ollama is None  # not ours, so shutdown() leaves it alone


def test_ollama_is_found_on_ports_ollama(tmp_path, monkeypatch):
    monkeypatch.setitem(settings.overrides, "ports.ollama", 11500)
    probed = []
    monkeypatch.setattr(runtime, "_healthy", lambda url: probed.append(url) or True)
    rt = Runtime(tmp_path / "llama-server")
    endpoint = rt.ensure_running(LocalModel("ollama", "qwen3:4b", None, 1))
    assert endpoint.base_url == "http://127.0.0.1:11500"
    assert probed == ["http://127.0.0.1:11500/api/version"]


def test_ollama_started_here_serves_on_ports_ollama(tmp_path, monkeypatch):
    monkeypatch.setitem(settings.overrides, "ports.ollama", 11500)
    started = {}

    class Running:
        def poll(self):
            return None

    def spawn(args, env=None):
        started.update(args=args, env=env)
        return Running()

    monkeypatch.setattr(runtime.shutil, "which", lambda name: "/opt/ollama")
    monkeypatch.setattr(runtime, "_spawn", spawn)
    monkeypatch.setattr(runtime, "_healthy", lambda url: "args" in started)  # answers once started
    rt = Runtime(tmp_path / "llama-server", start_timeout=5)
    endpoint = rt.ensure_running(LocalModel("ollama", "qwen3:4b", None, 1))
    assert started == {"args": ["/opt/ollama", "serve"], "env": {"OLLAMA_HOST": "127.0.0.1:11500"}}
    assert endpoint.base_url == "http://127.0.0.1:11500"


def test_ctrl_c_while_a_server_loads_stops_it(tmp_path, monkeypatch):
    """Ctrl+C or SIGTERM during the wait for health: nobody else would stop the half-started server (#93)."""
    proc = runtime._spawn([sys.executable, "-c", "import time; time.sleep(60)"])

    def interrupted(url):
        raise KeyboardInterrupt

    monkeypatch.setattr(runtime, "_healthy", interrupted)
    rt = Runtime(tmp_path / "llama-server", start_timeout=20)
    try:
        with pytest.raises(KeyboardInterrupt):
            rt._wait(proc, "http://127.0.0.1:1/health", "llama-server")
        assert proc.poll() is not None
    finally:
        if proc.poll() is None:
            proc.kill()
