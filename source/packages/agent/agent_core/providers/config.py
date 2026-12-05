"""Which model an agent runs on, turned into a provider spec: a plain description of one backend,
checked and with defaults filled in. factory.build() makes the provider from it.

The settings (provider, model, keys, local server) are documented once, in ethps.toml [model];
the environment variables that override them are listed there too. Keys are secrets, so they come
only from the environment (.env): KEY_ENV names each hosted provider's, and the optional
LOCAL_MODEL_API_KEY is for a running local server.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal, get_args
from urllib.parse import urlsplit

from agent_core import settings
from agent_core.providers.base import Company, Lane
from agent_core.providers.egress import PROXY_ENV, is_loopback
from agent_core.providers.http_model import Api, Dialect, server_name
from agent_core.providers.local_models.discovery import LocalModel

ANTHROPIC_DEFAULT_MODEL = "claude-haiku-5-5"
CLAUDE_CLI_DEFAULT_MODEL = "haiku"
CLAUDE_CLI_DEFAULT_COMMAND = "claude"
EFFORTS = ("low", "medium", "high", "xhigh", "max")
DEFAULT_EFFORT = "low"
OPENROUTER_URL = "https://openrouter.ai/api/v1"
GEMINI_DEFAULT_MODEL = "gemini-flash-lite-latest"
# Gemini's OpenAI-compatible API: chat completions at <GEMINI_URL>/chat/completions (no /v1).
GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/openai"
OPENAI_DEFAULT_MODEL = "gpt-6-luna"
OPENAI_URL = "https://api.openai.com"

#: The .env key of each provider that takes the user's own API key. One provider's key is never sent to another:
#: LLM_API_KEY usually holds an OpenRouter key.
KEY_ENV = {"openrouter": "LLM_API_KEY", "anthropic": "ANTHROPIC_API_KEY", "openai": "OPENAI_API_KEY", "gemini": "GEMINI_API_KEY"}

ProviderName = Literal["default", "ollama", "llama_cpp", "openrouter", "anthropic", "openai", "gemini", "claude_cli", "zkapi"]
PROVIDER_NAMES: tuple[str, ...] = get_args(ProviderName)


@dataclass(frozen=True)
class ModelChoice:
    """Which model an agent runs on: "default" (the app-wide model from ethps.toml [model]; most
    agents use it) or a provider plus a model:

    - "ollama": an Ollama tag, e.g. "qwen3:4b". Ollama is started if it isn't running. Not the same
      as model.provider = "ollama" in ethps.toml, which means "the local model in [model.local]":
      a running Ollama or llama-server, or a .gguf file this app starts (see spec_for).
    - "llama_cpp": a .gguf file, served by the llama-server at LLAMA_SERVER_PATH (one server each).
    - "openrouter", "anthropic", "openai", "gemini", "claude_cli": a hosted model id, e.g. "openai/gpt-4o-mini",
      "claude-haiku-5-5", "gpt-6-luna", "gemini-flash-lite-latest", "haiku". Requests leave the machine: test data only. claude_cli is for
      local development and testing only.
    - "zkapi": an OpenRouter model id, reached through the zkAPI client on this machine ([model.zkapi]).
    """

    provider: ProviderName = "default"
    model: str | None = None

    def __post_init__(self) -> None:
        if self.provider not in PROVIDER_NAMES:
            # error-message-ok: for developers writing a sub-agent, not for users
            raise ValueError(f"provider must be one of {PROVIDER_NAMES}, not {self.provider!r}")
        if self.provider == "default":
            if self.model is not None:
                # error-message-ok: for developers writing a sub-agent, not for users
                raise ValueError('the "default" provider takes its model from the environment')
        elif not (self.model or "").strip():
            # error-message-ok: for developers writing a sub-agent, not for users
            raise ValueError(f'the "{self.provider}" provider needs a model')


# --- specs: one per backend ---------------------------------------------------------------------


@dataclass(frozen=True)
class HttpSpec:
    """A model behind an HTTP API that is already running: Ollama, llama-server, or a hosted
    OpenAI-compatible API such as OpenRouter."""

    name: str  # names the server in error messages, e.g. "Ollama" or "OpenRouter"
    base_url: str  # server root, without /v1
    model: str
    api: Api
    num_ctx: int
    api_key: str = field(default="", repr=False)
    think: bool | None = None  # local reasoning models: False turns thinking off; None = default
    timeout: float = 600.0
    gateway: Company | None = None  # a gateway on this machine to this hosted company (the zkAPI client)
    chat_path: str = "/v1/chat/completions"  # api "openai": where chat completions are posted
    dialect: Dialect = "openrouter"  # a hosted OpenAI-compatible API: how it takes reasoning settings
    # A local model server ([model.local]). Only these can count as local, and only at a loopback
    # address: a hosted provider pointed at 127.0.0.1 (a proxy, a gateway) still sends data out.
    local: bool = False


@dataclass(frozen=True)
class StartLocalSpec:
    """A local model this app starts: an Ollama tag (llama_server None) or a .gguf file served by
    the llama-server at llama_server."""

    llama_server: Path | None
    model: LocalModel
    ctx_size: int
    think: bool | None = None


@dataclass(frozen=True)
class AnthropicSpec:
    model: str
    api_key: str = field(repr=False)
    effort: str
    timeout: float


@dataclass(frozen=True)
class ClaudeCliSpec:
    """FOR LOCAL DEVELOPMENT AND TESTING ONLY: the local Claude Code CLI and the developer's login."""

    model: str
    effort: str
    cli: str  # command name or full path; looked up when the provider is created
    config_dir: str  # CLAUDE_CONFIG_DIR for the CLI, "" = its default
    timeout: float


@dataclass(frozen=True)
class LaneSpec:
    """One model through a server per kind of call (zkapi with route_base_url or judge_base_url, #298): ("chat",
    spec) first, then ("route", spec) and/or ("judge", spec). See providers/lanes.py."""

    lanes: tuple[tuple[Lane, HttpSpec], ...]


@dataclass(frozen=True)
class FallbackSpec:
    """A hosted model with the local model as its stand-in when it fails (zkapi, fallback = "local")."""

    main: HttpSpec | LaneSpec
    local: HttpSpec | StartLocalSpec


ProviderSpec = HttpSpec | StartLocalSpec | AnthropicSpec | ClaudeCliSpec | LaneSpec | FallbackSpec


def spec_for(choice: ModelChoice) -> ProviderSpec:
    """The spec for one ModelChoice. "default" reads the app-wide model from the settings.

    Reads the settings and the environment (keys), so call it after settings.load_dotenv().
    Raises ValueError, naming the setting to fix, when something is missing or wrong.
    """
    if choice.provider == "default":
        provider, model = settings.get("model.provider"), settings.get("model.model")
        # The app-wide "ollama" means [model.local], which may be llama-server; only an agent's own
        # ModelChoice("ollama", tag) means an Ollama tag.
        if provider == "ollama":
            return _configured_local()
    else:
        provider, model = choice.provider, choice.model
    if provider == "anthropic":
        return _anthropic(model)
    if provider == "claude_cli":
        return _claude_cli(model)
    if provider == "openrouter":
        return _openrouter(model)
    if provider == "gemini":
        return _gemini(model)
    if provider == "openai":
        return _openai(model)
    if provider == "zkapi":
        return _zkapi(model)
    if provider == "ollama":
        return StartLocalSpec(None, LocalModel("ollama", model, None, 0), _ctx_size(), _think())
    return _llama_cpp(model)


# --- per backend --------------------------------------------------------------------------------


def _ctx_size() -> int:
    return settings.get("model.local.ctx_size")


def _think() -> bool | None:
    return settings.get("model.local.think")


def _timeout() -> float:
    return float(settings.get("model.timeout_s"))


def _effort() -> str:
    effort = (settings.get("model.effort") or "").strip().lower() or DEFAULT_EFFORT
    if effort not in EFFORTS:
        raise ValueError(
            f"LLM_EFFORT must be one of {', '.join(EFFORTS)}, not {effort!r}. Set model.effort in ethps.toml or LLM_EFFORT to one of them."
        )
    return effort


def _key(provider: str) -> str:
    """The provider's own key from .env (KEY_ENV), never another provider's."""
    name = KEY_ENV[provider]
    key = (os.environ.get(name) or "").strip()
    if not key:
        raise ValueError(f"The {provider} provider needs {name}. Add it to .env, then restart.")
    return key


def _vendor_id(model: str | None, default: str, family: str) -> str:
    """A company's own model id (no "vendor/" prefix, which only OpenRouter ids have); empty = `default`."""
    model = (model or "").strip() or default
    if "/" in model:  # an OpenRouter id left in LLM_MODEL, e.g. "openai/gpt-4o-mini"
        raise ValueError(
            f"LLM_MODEL={model!r} is not {'an' if family[0] in 'AEIOU' else 'a'} {family} model id. "
            f"Unset it or use a {family} id such as {default}."
        )
    return model


def _anthropic(model: str | None) -> AnthropicSpec:
    key = _key("anthropic")
    return AnthropicSpec(_vendor_id(model, ANTHROPIC_DEFAULT_MODEL, "Claude"), key, _effort(), _timeout())


def _claude_cli(model: str | None) -> ClaudeCliSpec:
    model = (model or "").strip() or CLAUDE_CLI_DEFAULT_MODEL
    if "/" in model or model.startswith("-"):  # e.g. an OpenRouter id left in LLM_MODEL
        raise ValueError(
            f"LLM_MODEL={model!r} is not a Claude model. Unset it or use a Claude model such as "
            f"{CLAUDE_CLI_DEFAULT_MODEL} or {ANTHROPIC_DEFAULT_MODEL}."
        )
    cli = (settings.get("model.claude_cli.command") or "").strip() or CLAUDE_CLI_DEFAULT_COMMAND
    config_dir = (settings.get("model.claude_cli.config_dir") or "").strip()
    return ClaudeCliSpec(
        model, _effort(), cli, config_dir, float(settings.get("model.claude_cli.timeout_s"))
    )


def _openrouter(model: str | None) -> HttpSpec:
    key = _key("openrouter")
    if not model:
        raise ValueError(
            "The openrouter provider needs a model id. Set model.model in ethps.toml or LLM_MODEL, e.g. openai/gpt-4o-mini."
        )
    # The provider adds /v1/chat/completions itself.
    base_url = (settings.get("model.base_url") or OPENROUTER_URL).rstrip("/").removesuffix("/v1")
    return HttpSpec(
        "OpenRouter", base_url, model, "openai", _ctx_size(), api_key=key, timeout=_timeout()
    )


def _gemini(model: str | None) -> HttpSpec:
    """Google Gemini through its OpenAI-compatible API, so it runs on the same provider as OpenRouter."""
    key = _key("gemini")
    model = _vendor_id((model or "").strip().removeprefix("models/"), GEMINI_DEFAULT_MODEL, "Gemini")
    return HttpSpec(
        "Gemini", GEMINI_URL, model, "openai", _ctx_size(), api_key=key, timeout=_timeout(),
        chat_path="/chat/completions", dialect="gemini",
    )  # fmt: skip


def _openai(model: str | None) -> HttpSpec:
    """OpenAI's own Chat Completions API, on the same provider as OpenRouter."""
    key = _key("openai")
    model = _vendor_id(model, OPENAI_DEFAULT_MODEL, "OpenAI")
    return HttpSpec("OpenAI", OPENAI_URL, model, "openai", _ctx_size(), api_key=key, timeout=_timeout(), dialect="openai")


#: The zkAPI clients' settings: the chat's own calls, then the lanes that may have a client of their own (#298).
ZKAPI_URL_SETTINGS: dict[Lane, str] = {
    "chat": "model.zkapi.base_url",
    "route": "model.zkapi.route_base_url",
    "judge": "model.zkapi.judge_base_url",
}


#: How each lane's client is named in errors ("Could not reach the zkAPI client for routing").
ZKAPI_LANE_NAMES: dict[Lane, str] = {
    "chat": "the zkAPI client",
    "route": "the zkAPI client for routing",
    "judge": "the zkAPI client for the intent judge",
}


def zkapi_base(url: str) -> str:
    """A zkAPI client address as ETHPS uses it: without a trailing / or /v1. Its OpenAI-compatible API is at
    {base}/v1 (chat completions, /models)."""
    return url.strip().rstrip("/").removesuffix("/v1").rstrip("/")


def zkapi_client_key(url: str) -> tuple[str, str, int | None, str]:
    """Which client an address names: scheme, host (every loopback name as one), port and path, after
    zkapi_base. Two settings with one key are one client; a gateway that routes by path stays two."""
    base = zkapi_base(url)
    address = _address(base) or ("", None)
    parts = urlsplit(base)
    return (parts.scheme.lower(), address[0], address[1], parts.path)


def zkapi_clients() -> dict[Lane, str]:
    """The zkAPI clients ETHPS uses, as {lane: base} (zkapi_base): always "chat" (base_url), then "route" and
    "judge" when their setting names another client than base_url (#298)."""
    chat = zkapi_base(settings.get(ZKAPI_URL_SETTINGS["chat"]))
    clients: dict[Lane, str] = {"chat": chat}
    for lane, key in ZKAPI_URL_SETTINGS.items():
        url = zkapi_base(settings.get(key))
        if lane != "chat" and url and zkapi_client_key(url) != zkapi_client_key(chat):
            clients[lane] = url
    return clients


def _zkapi(model: str | None) -> HttpSpec | LaneSpec | FallbackSpec:
    """OpenRouter through the zkAPI client on this machine: no account key here (the client pays with a
    short-lived key it buys by proof), so any placeholder key does. Its address is 127.0.0.1, but the
    data goes to OpenRouter: the gateway flag keeps it from counting as local. With route_base_url or
    judge_base_url, those calls go to their own clients (LaneSpec, #298)."""
    if not model:
        raise ValueError(
            "The zkapi provider needs an OpenRouter model id. Set model.model in ethps.toml or LLM_MODEL, e.g. anthropic/claude-haiku-4.5."
        )
    clients = zkapi_clients()
    on_this_machine = is_loopback(urlsplit(clients["chat"]).hostname or "")
    for lane, url in clients.items():
        # The page's route note and LLM_PROXY_URL follow base_url: a client elsewhere would be reached from this
        # machine's address while the note says the client is on this computer, or the other way round.
        if is_loopback(urlsplit(url).hostname or "") != on_this_machine:
            where = "on this computer" if on_this_machine else "on another machine"
            raise ValueError(
                f"{ZKAPI_URL_SETTINGS[lane]} must name a zkAPI client {where}, as model.zkapi.base_url does. "
                f"Set it to a client {where} in ethps.local.toml, or leave it empty to use base_url's client, then restart ETHPS."
            )

    def client(lane: Lane, base: str) -> HttpSpec:
        return HttpSpec(
            ZKAPI_LANE_NAMES[lane], base, model, "openai", _ctx_size(), api_key="zkapi", timeout=_timeout(), gateway="openrouter"
        )  # fmt: skip

    specs = tuple((lane, client(lane, base)) for lane, base in clients.items())
    main: HttpSpec | LaneSpec = LaneSpec(specs) if len(specs) > 1 else specs[0][1]
    if settings.get("model.zkapi.fallback") == "none":
        return main
    return FallbackSpec(main, _configured_local())


def _llama_cpp(model_file: str | None) -> StartLocalSpec:
    server = settings.get("model.local.llama_server_path")
    if not server or not Path(server).is_file():
        raise ValueError(
            "A llama_cpp model needs LLAMA_SERVER_PATH set to the llama-server program. Set it, then restart."
        )
    path = Path(model_file or "")
    if not path.is_file():
        raise ValueError(
            f"The model file was not found: {model_file}. Check the path to the .gguf file."
        )
    return StartLocalSpec(Path(server), _gguf(path), _ctx_size(), _think())


def _configured_local() -> HttpSpec | StartLocalSpec:
    """The app-wide local model, [model.local]: a running server, or llama-server we start."""
    if base_url := settings.get("model.local.base_url"):
        model = settings.get("model.local.name")
        if not model:
            raise ValueError(
                "LOCAL_MODEL_BASE_URL is set, so set LOCAL_MODEL_NAME too (model.local.name in ethps.toml)."
            )
        _refuse_known_gateway(base_url)
        api = settings.get("model.local.api")
        return HttpSpec(
            server_name(base_url, api), base_url, model, api, _ctx_size(),
            api_key=os.environ.get("LOCAL_MODEL_API_KEY") or "", think=_think(), timeout=_timeout(), local=True,
        )  # fmt: skip
    server = settings.get("model.local.llama_server_path")
    model_file = settings.get("model.local.model_file")
    if not server or not model_file:
        raise ValueError(
            "Set LLAMA_SERVER_PATH and LOCAL_MODEL_FILE to start a model, "
            "or LOCAL_MODEL_BASE_URL and LOCAL_MODEL_NAME to use a running server."
        )
    for name, path in (("LLAMA_SERVER_PATH", server), ("LOCAL_MODEL_FILE", model_file)):
        if not Path(path).is_file():
            raise ValueError(f"{name} is not a file: {path}. Check the path, then restart.")
    return StartLocalSpec(Path(server), _gguf(Path(model_file)), _ctx_size(), _think())


def _address(url: str) -> tuple[str, int | None] | None:
    """(host, port) of a URL, every loopback name as one host; None when it can't be read."""
    try:
        parts = urlsplit(url.strip())
        port = parts.port or {"http": 80, "https": 443}.get(parts.scheme.lower())
    except ValueError:
        return None
    host = (parts.hostname or "").lower()
    if not host:
        return None
    return ("loopback" if is_loopback(host) else host, port)


def _refuse_known_gateway(base_url: str) -> None:
    """The local model counts as local, so its address must not be one this app knows forwards
    elsewhere: the zkAPI client, the hosted model's own address, or the outgoing proxy."""
    local = _address(base_url)
    known = {
        **{f"{key} (a zkAPI client, which sends to OpenRouter)": settings.get(key) for key in ZKAPI_URL_SETTINGS.values()},
        "model.base_url (the hosted model's address)": settings.get("model.base_url"),
        f"{PROXY_ENV} (the outgoing proxy)": os.environ.get(PROXY_ENV),
    }  # fmt: skip
    for name, url in known.items():
        if local is not None and url and _address(url) == local:
            raise ValueError(
                f"LOCAL_MODEL_BASE_URL is the same address as {name}, so it is not a model on this machine. "
                "Point it at Ollama or llama-server (model.local.base_url in ethps.toml), then restart."
            )


def _gguf(path: Path) -> LocalModel:
    return LocalModel("app", path.name, path, path.stat().st_size)
