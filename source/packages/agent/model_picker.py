"""The page's model picker, server side: which models this machine can run, which hosted models exist, the
API keys (OpenRouter, Anthropic, OpenAI, Gemini), and each chat's model on every request.

The page keeps the lists (pinned models, added OpenRouter ids, efforts: state_db "ethps.models.v1") and
each chat's model (chats_db). It names a chat's model on every /chat and /judge request as a "pick":
{"provider", "id", "effort"?, "think"?}. A request without one runs on the app-wide model (ethps.toml
[model]). Every call of that turn uses the pick, and the masking follows it: a hosted pick reads the whole
chat with private values hidden (server.py _chat), so a chat that moves from a local model to a hosted one
never sends what the local model read.

Nothing here logs a key, a model's answer or a path; only outcomes.
"""

from __future__ import annotations

import logging
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import httpx

from agent_core import net_log, settings
from agent_core.providers.base import GenerateParams, Provider
from agent_core.providers.config import (
    ANTHROPIC_DEFAULT_MODEL,
    CLAUDE_CLI_DEFAULT_MODEL,
    EFFORTS,
    GEMINI_DEFAULT_MODEL,
    GEMINI_URL,
    KEY_ENV,
    OPENAI_DEFAULT_MODEL,
    OPENAI_URL,
    OPENROUTER_URL,
    ZKAPI_LANE_NAMES,
    ZKAPI_URL_SETTINGS,
    ModelChoice,
    zkapi_clients,
)
from agent_core.providers.egress import describe_route, load_egress
from agent_core.providers.http_model import HttpModelProvider
from agent_core.providers.local_models import discovery
from agent_core.providers.local_models.downloads import default_models_dir
from agent_core.providers.zkapi import ClientCheck, check_clients
from llm_guardrails.secret_gate import ungated

log = logging.getLogger("model_picker")

#: What the page may pick.
PICKABLE = frozenset({"ollama", "llama_cpp", "openrouter", "zkapi", "anthropic", "openai", "gemini", "claude_cli"})
#: The companies' own APIs: their own model ids, never an OpenRouter "vendor/model" one.
VENDORS = frozenset({"anthropic", "openai", "gemini"})
#: OpenRouter's `reasoning.effort` values that ETHPS offers ("max" is Anthropic's own API only).
ROUTER_EFFORTS = ("low", "medium", "high", "xhigh")
#: The efforts each hosted provider takes from a pick. Gemini takes none: its models think as they need.
_EFFORTS: dict[str, tuple[str, ...]] = {"openrouter": ROUTER_EFFORTS, "zkapi": ROUTER_EFFORTS, "openai": ROUTER_EFFORTS, "anthropic": EFFORTS}
_ID = re.compile(r"^~?[A-Za-z0-9._:/@+-]{1,200}$")  # "~openai/gpt-luna-latest": OpenRouter's aliases
# What the Claude CLI takes: its aliases or a Claude model name ("claude-haiku-5-5").
_CLI_MODEL = re.compile(r"^(?:opus|sonnet|haiku|claude-[a-z0-9.-]{1,80})$")
#: An API key as pasted: printable ASCII, no spaces or line breaks (a line break would add a line to .env).
_API_KEY = re.compile(r"^[\x21-\x7e]{8,400}$")
_TIMEOUT_S = 10.0


class PickError(ValueError):
    """A pick or model request the page should not have sent, or one this machine cannot serve. The message is
    for the user (it never quotes a key)."""


@dataclass(frozen=True)
class Pick:
    """A chat's model: the provider to build (shared by every chat on it) and this chat's own settings."""

    choice: ModelChoice
    effort: str | None = None
    think: bool | None = None

    def params(self) -> GenerateParams | None:
        """The per-call settings over the agent's own, or None when the pick sets none."""
        update: dict[str, Any] = {}
        if self.effort is not None:
            update["effort"] = self.effort
        if self.think is not None:
            update["think"] = self.think
        return GenerateParams(**update) if update else None


def parse_pick(raw: object) -> Pick | None:
    """The request's "model" field as a Pick; None (absent or null) is the app-wide model. Raises PickError."""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        # error-message-ok: for developers; the page always sends an object
        raise PickError("model must be an object with a provider and an id")
    provider, model_id = raw.get("provider"), raw.get("id")
    if provider not in PICKABLE:
        raise PickError("This model's kind is not one ETHPS can run. Pick another model.")
    if not isinstance(model_id, str) or (provider != "llama_cpp" and not _ID.match(model_id)):
        raise PickError("This model id is not one ETHPS can use. Pick the model again.")
    if provider == "llama_cpp" and not (model_id.lower().endswith(".gguf") and Path(model_id).is_file()):
        raise PickError("This model file is not on this computer any more. Pick another model.")
    if provider == "claude_cli" and not _CLI_MODEL.match(model_id):
        raise PickError("The Claude CLI runs only Claude models. Pick a Claude model, or another route in More models.")
    if provider in VENDORS and "/" in model_id:
        raise PickError("This model id is not one ETHPS can use. Pick the model again.")
    effort, think = raw.get("effort"), raw.get("think")
    if effort is not None and effort not in _EFFORTS.get(provider, ()):
        raise PickError("This effort does not apply to this model. Choose the effort again.")
    if think is not None and not isinstance(think, bool):
        # error-message-ok: for developers; the page sends a boolean
        raise PickError("think must be true or false")
    local = provider in ("ollama", "llama_cpp")
    return Pick(ModelChoice(provider, model_id), effort, think if local else None)


# --- local models --------------------------------------------------------------------------------


def _ollama_url() -> str:
    return f"http://127.0.0.1:{settings.get('ports.ollama')}"


def _ollama_exe() -> str | None:
    if found := shutil.which("ollama"):
        return found
    if sys.platform == "win32":
        exe = Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "Ollama" / "ollama.exe"
        return str(exe) if exe.is_file() else None
    return None


def _ollama_tags() -> list[dict[str, Any]] | None:
    """Ollama's models from the running server, or None when it does not answer."""
    try:
        with httpx.Client(timeout=2.0, trust_env=False) as http:
            response = http.get(f"{_ollama_url()}/api/tags")
        models = response.json().get("models") if response.status_code == 200 else None
    except (httpx.HTTPError, ValueError, AttributeError):
        return None
    if not isinstance(models, list):
        return None
    return [{"id": m["name"], "size": int(m.get("size") or 0)} for m in models if isinstance(m, dict) and isinstance(m.get("name"), str)]


def ollama_status() -> str:
    """"running", "installed" (ETHPS starts it when a model of it is picked) or "missing"."""
    try:
        with httpx.Client(timeout=1.5, trust_env=False) as http:
            if http.get(f"{_ollama_url()}/api/version").status_code == 200:
                return "running"
    except httpx.HTTPError:
        pass
    return "installed" if _ollama_exe() else "missing"


_indexed: tuple[float, list[Path]] | None = None
_INDEX_KEEP_S = 600.0
_INDEX_QUERY = (
    "$c = New-Object -ComObject ADODB.Connection;"
    "$c.Open(\"Provider=Search.CollatorDSO;Extended Properties='Application=Windows';\");"
    "$r = $c.Execute(\"SELECT System.ItemPathDisplay FROM SYSTEMINDEX WHERE System.FileExtension = '.gguf'\");"
    "while (-not $r.EOF) { $r.Fields.Item('System.ItemPathDisplay').Value; $r.MoveNext() }"
)


def _windows_indexed_gguf() -> list[Path]:
    """.gguf files the Windows search index knows about: a quick look, never a disk scan. Kept for ten minutes."""
    global _indexed
    if sys.platform != "win32":
        return []
    if _indexed is not None and time.monotonic() - _indexed[0] < _INDEX_KEEP_S:
        return _indexed[1]
    found: list[Path] = []
    try:
        out = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", _INDEX_QUERY],
            capture_output=True, text=True, timeout=8, check=False,
        )  # fmt: skip
        found = [Path(line.strip()) for line in out.stdout.splitlines() if line.strip().lower().endswith(".gguf")]
    except (OSError, subprocess.SubprocessError):
        pass
    _indexed = (time.monotonic(), found)
    return found


def _gguf_entries(include_index: bool) -> list[dict[str, Any]]:
    paths: list[Path] = [m.path for m in discovery.find_models(default_models_dir(), scan_other_apps=False) if m.path]
    paths += [m.path for m in discovery._gguf_files(Path.home() / ".lmstudio" / "models", "lmstudio") if m.path]  # noqa: SLF001
    if configured := settings.get("model.local.model_file"):
        paths.append(Path(configured))
    if include_index:
        paths += _windows_indexed_gguf()
    seen: set[str] = set()
    out = []
    for path in paths:
        key = str(path).lower()
        if key in seen or path.name.lower().startswith("mmproj") or not path.is_file():
            continue
        seen.add(key)
        out.append({"id": str(path), "name": path.stem, "size": path.stat().st_size})
    return out


def local_catalog() -> dict[str, Any]:
    """What can run on this machine: Ollama's models (and whether Ollama runs), and .gguf files with whether
    llama-server is set up to run them. Without Ollama, the Windows search index is asked for .gguf files too;
    they are listed, but ETHPS does not install anything for them."""
    status = ollama_status()
    ollama: list[dict[str, Any]] = []
    if status == "running":
        ollama = _ollama_tags() or []
    else:
        for root in discovery._ollama_dirs():  # noqa: SLF001 - read the manifests while Ollama is not running
            ollama += [{"id": m.name, "size": m.size_bytes} for m in discovery._ollama_models(root)]  # noqa: SLF001
    server = settings.get("model.local.llama_server_path")
    return {
        "ollama": status,
        "ollamaModels": sorted(ollama, key=lambda m: m["size"]),
        "llamaServer": bool(server) and Path(server).is_file(),
        "gguf": _gguf_entries(include_index=status == "missing"),
    }


# --- hosted models -------------------------------------------------------------------------------

_router_cache: tuple[float, dict[str, dict[str, Any]]] | None = None
_ROUTER_KEEP_S = 3600.0
_router_lock = threading.Lock()


def _client(url: str, name: str) -> httpx.Client:
    """A client for a model company: through LLM_PROXY_URL when it is set, like the chat requests."""
    proxy = load_egress().proxy_for(urlsplit(url).hostname, "model")
    return httpx.Client(
        timeout=_TIMEOUT_S, proxy=proxy, trust_env=False, follow_redirects=False,
        event_hooks=net_log.hooks(name, describe_route(proxy), sync=True),
    )  # fmt: skip


def router_models() -> dict[str, dict[str, Any]]:
    """OpenRouter's public model list (no key needed): id -> {"name", "reasoning"}. Kept for an hour.
    Raises PickError when OpenRouter cannot be reached."""
    global _router_cache
    with _router_lock:
        if _router_cache is not None and time.monotonic() - _router_cache[0] < _ROUTER_KEEP_S:
            return _router_cache[1]
        try:
            with _client(OPENROUTER_URL, "OpenRouter models") as http:
                response = http.get(f"{OPENROUTER_URL}/models")
            data = response.json().get("data") if response.status_code == 200 else None
        except (httpx.HTTPError, ValueError, AttributeError):
            data = None
        if not isinstance(data, list):
            raise PickError("OpenRouter could not be reached to check models. Try again in a moment.")
        models = {
            m["id"]: {"name": str(m.get("name") or m["id"]), "reasoning": "reasoning" in (m.get("supported_parameters") or [])}
            for m in data if isinstance(m, dict) and isinstance(m.get("id"), str)
        }  # fmt: skip
        _router_cache = (time.monotonic(), models)
        return models


def check_ids(ids: object) -> dict[str, dict[str, Any] | None]:
    """For each OpenRouter id: its name and whether it reasons, or None when OpenRouter has no such model."""
    if not isinstance(ids, list) or not 1 <= len(ids) <= 50 or not all(isinstance(i, str) and _ID.match(i) for i in ids):
        # error-message-ok: for developers; the page sends at most the listed ids
        raise PickError("ids must be a list of 1 to 50 OpenRouter model ids")
    known = router_models()
    return {i: known.get(i) for i in ids}


def app_default() -> dict[str, str]:
    """The app-wide model (ethps.toml [model]) that a chat without its own model runs on, for the picker to name:
    {"provider", "id"}. "ollama" here is [model.local], which may be llama-server: "local" then."""
    provider = settings.get("model.provider")
    if provider == "ollama":
        if settings.get("model.local.base_url"):
            name = settings.get("model.local.name") or ""
            return {"provider": "ollama" if settings.get("model.local.api") == "ollama" else "local", "id": name}
        return {"provider": "llama_cpp", "id": settings.get("model.local.model_file") or ""}
    defaults = {"anthropic": ANTHROPIC_DEFAULT_MODEL, "openai": OPENAI_DEFAULT_MODEL, "gemini": GEMINI_DEFAULT_MODEL, "claude_cli": CLAUDE_CLI_DEFAULT_MODEL}
    return {"provider": provider, "id": settings.get("model.model") or defaults.get(provider, "")}


_zkapi_seen: tuple[float, ClientCheck] | None = None
_ZKAPI_KEEP_S = 15.0


def cloud_status() -> dict[str, Any]:
    """Whether each hosted route can be used now: its key in .env (KEY_ENV), and a zkAPI client that answers, with
    the model ids it serves (only those a pick may name). The client's answer is kept for 15 seconds: a client that
    is not running costs a two-second wait to find out."""
    global _zkapi_seen
    if _zkapi_seen is None or time.monotonic() - _zkapi_seen[0] > _ZKAPI_KEEP_S:
        checks = check_clients(zkapi_clients())
        # The chat client's model list; a status that is not "ok" for any client the chat would use (#298).
        failing = next((c for c in checks.values() if c.status != "ok"), None)
        _zkapi_seen = (time.monotonic(), failing or checks["chat"])
    zkapi = _zkapi_seen[1]
    return {
        "keys": {route: bool((os.environ.get(name) or "").strip()) for route, name in KEY_ENV.items()},
        "zkapi": zkapi.status,
        "zkapiModels": [i for i in zkapi.models if _ID.match(i)],
    }


def _bearer(key: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {key}"}


@dataclass(frozen=True)
class KeyCheck:
    """How a company checks a key: a GET that answers 200 only with a key it accepts."""

    company: str
    keys_page: str  # where the user makes a key
    url: str
    headers: Callable[[str], dict[str, str]]


#: The routes that take the user's own key (KEY_ENV), and how each company checks it.
KEY_CHECKS = {
    "openrouter": KeyCheck("OpenRouter", "openrouter.ai/keys", f"{OPENROUTER_URL}/key", _bearer),
    "anthropic": KeyCheck(
        "Anthropic",
        "console.anthropic.com/settings/keys",
        "https://api.anthropic.com/v1/models",
        lambda key: {"x-api-key": key, "anthropic-version": "2023-06-01"},
    ),
    "openai": KeyCheck("OpenAI", "platform.openai.com/api-keys", f"{OPENAI_URL}/v1/models", _bearer),
    "gemini": KeyCheck("Google", "aistudio.google.com/apikey", f"{GEMINI_URL}/models", lambda key: {"x-goog-api-key": key}),
}


def save_key(route: object, key: object) -> None:
    """Checks the key with the route's company, then saves it in .env (KEY_ENV) and in this server's environment.
    Raises PickError when it is not a key or the company refuses it."""
    if not isinstance(route, str) or route not in KEY_CHECKS:
        # error-message-ok: for developers; the page sends one of the key routes
        raise PickError("route must be openrouter, anthropic, openai or gemini")
    check = KEY_CHECKS[route]
    if not isinstance(key, str) or not _API_KEY.match(key.strip()):
        raise PickError(f"That does not look like an API key. Copy it from {check.keys_page}, then try again.")
    key = key.strip()
    try:
        with _client(check.url, f"{check.company} key check") as http:
            status = http.get(check.url, headers=check.headers(key)).status_code
    except httpx.HTTPError:
        raise PickError(f"{check.company} could not be reached to check the key. Try again in a moment.") from None
    if status in (400, 401, 403):  # Google answers a wrong key with 400
        raise PickError(f"{check.company} does not accept this key. Check it at {check.keys_page}, then try again.")
    if status != 200:
        raise PickError(f"{check.company} could not check the key just now. Try again in a moment.")
    write_env({KEY_ENV[route]: key})
    os.environ[KEY_ENV[route]] = key
    # error-message-ok: a log line, not an error
    log.info("saved a new %s key in .env", check.company)


def write_env(values: dict[str, str], path: Path | None = None) -> None:
    """Sets keys in .env in place (missing ones appended), creating it from .env.example first. Like
    scripts/ethps/config.mjs writeEnv, so either can write the file."""
    path = path or settings.DATA_DIR / ".env"
    example = settings.REPO_ROOT / ".env.example"
    text = path.read_text(encoding="utf-8") if path.is_file() else example.read_text(encoding="utf-8") if example.is_file() else ""
    lines = text.splitlines()
    missing = []
    for key, value in values.items():
        pattern = re.compile(rf"^\s*{re.escape(key)}\s*=")
        at = next((i for i, line in enumerate(lines) if pattern.match(line)), None)
        if at is None:
            missing.append(f"{key}={value}")
        else:
            lines[at] = f"{key}={value}"
    if missing:
        lines += ["", "# Written by the page's model picker", *missing]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass  # Windows has no Unix modes


# --- loading -------------------------------------------------------------------------------------


def warm(provider: Provider, pick: Pick | None) -> None:
    """Gets a picked model (None: the app-wide one) ready to answer, so the first message does not wait and a model
    that cannot run fails here, before the chat moves to it. Blocking. Raises PickError with words for the user."""
    provider_name = pick.choice.provider if pick else settings.get("model.provider")
    if provider_name == "zkapi":
        # Every client the chat will use: with route_base_url or judge_base_url, a message's first call is routing (#298).
        for lane, check in check_clients(zkapi_clients()).items():
            if check.status != "ok":
                which = "The zkAPI client" if lane == "chat" else f"{ZKAPI_LANE_NAMES[lane][0].upper()}{ZKAPI_LANE_NAMES[lane][1:]}"
                raise PickError(f"{which} ({ZKAPI_URL_SETTINGS[lane]}) is not answering. Start it, then pick the model again.")
        return
    provider = ungated(provider)  # the pool's provider is behind the secret gate; loading needs its own type
    if not isinstance(provider, HttpModelProvider) or provider.api != "ollama":
        return  # hosted: nothing to load; llama-server: ready once started (factory)
    try:
        with httpx.Client(timeout=float(settings.get("model.timeout_s")), trust_env=False) as http:
            # An empty prompt loads the model and keeps it in memory, with the context size the chat asks for (Ollama
            # reloads a model asked for with another). The app-wide model is at [model.local], perhaps not this one.
            url = (settings.get("model.local.base_url") if pick is None else "") or _ollama_url()
            body = {"model": provider.model, "keep_alive": "30m", **({"options": {"num_ctx": provider.num_ctx}} if provider.num_ctx else {})}
            response = http.post(f"{url.rstrip('/')}/api/generate", json=body)
    except httpx.HTTPError:
        raise PickError(f"Ollama stopped answering while loading {provider.model}. Try again.") from None
    if response.status_code == 404:
        raise PickError(f"Ollama does not have {provider.model}. Download it with ollama pull {provider.model}, then pick it again.")
    if response.status_code != 200:
        raise PickError(f"Ollama could not load {provider.model}: it needs more memory than is free. Close other programs or pick a smaller model.")
