"""Make a local model servable and return the endpoint to talk to it."""

import os
import secrets
import shutil
import socket
import subprocess
import threading
import time
import urllib.request
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from agent_core import settings
from agent_core.providers.local_models.discovery import LocalModel


@dataclass(frozen=True)
class Endpoint:
    base_url: str  # server root, e.g. "http://127.0.0.1:11434"
    model: str
    api: Literal["openai", "ollama"]  # llama-server: /v1/chat/completions; Ollama: /api/chat
    # Bearer key for a llama-server we started (random per start); "" for Ollama.
    api_key: str = ""


class StartError(Exception):
    pass


class Runtime:
    """Starts llama-server or Ollama as needed. Only ever stops processes it started itself."""

    def __init__(self, llama_server: Path | None, ctx_size: int = 8192, start_timeout: float = 120):
        self.llama_server = llama_server  # None when only Ollama models are served
        # Context window for every model we serve. llama-server otherwise uses the model's full
        # context (huge RAM); the factory also passes it to Ollama as num_ctx.
        self.ctx_size = ctx_size
        self.start_timeout = start_timeout
        self._llama: subprocess.Popen | None = None
        self._llama_model: Path | None = None
        self._llama_url = ""
        self._llama_key = ""
        self._ollama: subprocess.Popen | None = None

    def ensure_running(self, model: LocalModel) -> Endpoint:
        if model.source == "ollama":
            return Endpoint(self._ensure_ollama(), model.name, "ollama")
        if model.path is None:
            raise StartError(f"{model.name} has no file to run")
        if self.llama_server is None:
            raise StartError("no llama-server executable is configured (LLAMA_SERVER_PATH)")
        self._ensure_llama_server(model.path)
        return Endpoint(self._llama_url, model.path.stem, "openai", self._llama_key)

    def shutdown(self) -> None:
        _stop(self._llama)
        _stop(self._ollama)
        self._llama = self._llama_model = self._ollama = None

    def _ensure_ollama(self) -> str:
        """Ollama's address (ethps.toml ports.ollama), starting it there if nothing answers."""
        host = f"127.0.0.1:{settings.get('ports.ollama')}"
        url = f"http://{host}"
        if _healthy(f"{url}/api/version"):
            return url  # already running, whoever started it
        exe = shutil.which("ollama") or _default_ollama_exe()
        if not exe:
            raise StartError("Ollama is not installed")
        self._ollama = _spawn([exe, "serve"], env={"OLLAMA_HOST": host})
        self._wait(self._ollama, f"{url}/api/version", "Ollama")
        return url

    def _ensure_llama_server(self, path: Path) -> None:
        if self._llama and self._llama.poll() is None and self._llama_model == path:
            return
        _stop(self._llama)  # one model at a time
        port = _free_port()
        self._llama_url = f"http://127.0.0.1:{port}"
        self._llama_key = secrets.token_urlsafe(24)
        # llama-server reads LLAMA_API_KEY; the key stays off the command line (other users' ps).
        self._llama = _spawn(
            llama_server_args(self.llama_server, path, port, self.ctx_size), env={"LLAMA_API_KEY": self._llama_key}
        )
        self._llama_model = path
        self._wait(self._llama, f"{self._llama_url}/health", "llama-server")

    def _wait(self, proc: subprocess.Popen, health_url: str, name: str) -> None:
        deadline = time.monotonic() + self.start_timeout
        try:
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    raise StartError(
                        f"{name} exited with code {proc.returncode} while starting{_tail(proc)}"
                    )
                if _healthy(health_url):
                    return
                time.sleep(0.5)
        except KeyboardInterrupt:  # Ctrl+C or SIGTERM while it loads: nobody would stop it later
            _stop(proc)
            raise
        _stop(proc)
        raise StartError(
            f"{name} did not become ready within {self.start_timeout:.0f}s{_tail(proc)}"
        )


def llama_server_args(server: Path, model: Path, port: int, ctx_size: int) -> list[str]:
    """How we start llama-server. It reads the user's private messages, and any web page the user
    visits can send requests to 127.0.0.1, so: a random API key (passed in the environment, not on
    the command line), no slots endpoint (it can show the last prompt), no web UI, and CORS limited to
    an origin that does not exist (only our Python server calls it, never a browser)."""
    return [
        str(server),
        "-m", str(model),
        "--host", "127.0.0.1",
        "--port", str(port),
        "-c", str(ctx_size),
        "--jinja",  # needed for tool calling
        "--no-slots",
        "--no-webui",
        "--cors-origins", "http://127.0.0.1:1",
    ]  # fmt: skip


def _healthy(url: str) -> bool:
    try:
        with urllib.request.urlopen(url, timeout=2) as response:
            return response.status == 200  # llama-server answers 503 while the model loads
    except OSError:
        return False


def _spawn(args: list[str], env: dict[str, str] | None = None) -> subprocess.Popen:
    """Start `args` with `env` added to this process's environment."""
    proc = subprocess.Popen(
        args,
        env={**os.environ, **(env or {})},
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    # Keep the last lines of output for error messages. Reading also stops a full pipe from
    # blocking the server.
    proc.tail = deque(maxlen=20)
    proc.reader = threading.Thread(target=proc.tail.extend, args=(proc.stdout,), daemon=True)
    proc.reader.start()
    return proc


def _tail(proc: subprocess.Popen) -> str:
    """The server's last output lines, e.g. "cudaMalloc failed: out of memory"."""
    if reader := getattr(proc, "reader", None):
        reader.join(timeout=2)
    lines = [line.rstrip() for line in getattr(proc, "tail", ()) if line.strip()]
    return ":\n" + "\n".join(lines[-10:]) if lines else ""


def _stop(proc: subprocess.Popen | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _default_ollama_exe() -> str | None:
    exe = Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "Ollama" / "ollama.exe"
    return str(exe) if os.name == "nt" and exe.is_file() else None
