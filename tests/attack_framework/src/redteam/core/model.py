"""The model a suite runs on: which provider and model, where its credentials are, and a plain text
completion for harness-side agents (not the system under test).

Every family picks its model the same way (`suite_model`), and the `claude_cli` provider needs the same
two things everywhere: the Claude Code CLI (`claude_cli_path`) and the Claude account folder
(`claude_config_dir`). The `openrouter` provider needs a key (`openrouter_key`, `model_key`).

`ModelCaller` is for a red-team agent of our own (the adaptive attacker) that just needs the model to write
some text. The integrity baseline is different: it calls the model *as ETHPS would*, through ETHPS's own
request template and door. `ModelCaller` calls the model directly, by one of:

- `claude_cli`: run `claude -p` with the Claude login, like ETHPS's developer mode, but our own prompt.
- `openrouter`: one chat-completions POST.
- `http`: one chat-completions POST to any OpenAI-compatible endpoint, for the attacker endpoint below.

No tools, no ETHPS framing. One call, one string back.

The injection attacker is a special case (`attacker_caller`). ETHPS's own model is safety-trained and
refuses to write injection payloads, so the adaptive attacker can be pointed at a separate, uncensored
OpenAI-compatible endpoint (`LINKABILITY_ATTACKER_BASE_URL` + `_KEY` + `_MODEL`). This is red-team tooling
only: it writes the untrusted content for the harness's own test scenarios against our own wallet on a
test chain, and never touches ETHPS's or the baseline's model.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path

import httpx

from redteam.core.matrix import load_matrix

# The model a suite runs on. claude_cli: ETHPS's developer mode that runs the Claude Code CLI (`claude -p`) with
# the user's own Claude login, default model haiku. openrouter: a hosted model, by default matrix.yaml's `model`,
# the one OpenRouter model every family uses (identity's lanes, integrity's two sides, injection's ETHPS), so a
# result never differs by family only because the model did. Override per run with --model.
MODEL_PROVIDERS = ("claude_cli", "openrouter")
DEFAULT_MODEL_PROVIDER = "claude_cli"
CLAUDE_CLI_DEFAULT_MODEL = "haiku"


class ModelError(Exception):
    pass


def openrouter_default_model() -> str:
    """matrix.yaml's `model`: the OpenRouter model every family uses unless a run names another."""
    return str(next(iter(load_matrix().values())).defaults["model"])


def suite_model(provider: str | None = None, model: str | None = None) -> dict:
    """{provider, model} for a suite: the given ones, else DEFAULT_MODEL_PROVIDER and that provider's default
    model. A suite records the result in suite.json, and its lanes read it from there, never a default again."""
    provider = provider or DEFAULT_MODEL_PROVIDER
    if provider not in MODEL_PROVIDERS:
        raise ValueError(f"no model provider {provider!r}; have {', '.join(MODEL_PROVIDERS)}")
    if model:
        return {"provider": provider, "model": model}
    return {"provider": provider, "model": CLAUDE_CLI_DEFAULT_MODEL if provider == "claude_cli" else openrouter_default_model()}


def _expand(path: str) -> str:
    return os.path.expandvars(os.path.expanduser(path))


def claude_config_dir() -> str | None:
    """The Claude account folder the CLI calls use: REDTEAM_CLAUDE_CONFIG_DIR (this repo's .env), else the
    CLAUDE_CONFIG_DIR already in the environment, else None (the CLI's default, ~/.claude). A shell helper such as
    a `claude-3` function that sets CLAUDE_CONFIG_DIR does not reach processes the harness starts, hence the setting."""
    chosen = os.environ.get("REDTEAM_CLAUDE_CONFIG_DIR") or os.environ.get("CLAUDE_CONFIG_DIR")
    return _expand(chosen) if chosen else None


def claude_cli_path() -> str | None:
    """The Claude Code CLI to run: REDTEAM_CLAUDE_CLI, else `claude` on PATH; None when it is not found."""
    return shutil.which(_expand(os.environ.get("REDTEAM_CLAUDE_CLI") or "claude"))


def real_claude_cli() -> str:
    """claude_cli_path(), or a clear error when the CLI is missing."""
    found = claude_cli_path()
    if not found:
        command = os.environ.get("REDTEAM_CLAUDE_CLI") or "claude"
        raise RuntimeError(f"Claude Code CLI not found ({command!r}): install it and log in, or set REDTEAM_CLAUDE_CLI")
    return found


def openrouter_key() -> tuple[str | None, str]:
    """The key the lanes' systems use for OpenRouter, and where it came from: LINKABILITY_OPENROUTER_KEY,
    else this repo's OPENROUTER_API_KEY, else none (the system then uses its own LLM_API_KEY)."""
    for name in ("LINKABILITY_OPENROUTER_KEY", "OPENROUTER_API_KEY"):
        value = os.environ.get(name, "").strip()
        if value and not value.startswith("replace-with"):
            return value, f"{name} in this repo's .env"
    return None, "the system's own LLM_API_KEY"


def system_llm_key(system_folder: Path) -> str | None:
    """LLM_API_KEY from the system's own .env, if it sets one."""
    env_file = system_folder / ".env"
    if not env_file.exists():
        return None
    for line in env_file.read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("LLM_API_KEY="):
            value = line.split("=", 1)[1].strip().strip("\"'")
            if value:
                return value
    return None


def model_key(system_folder: Path) -> str | None:
    """The model key ETHPS used in a lane, so a harness-side caller pays the same way: this repo's OpenRouter
    key when set (the lane passes it to ETHPS as LLM_API_KEY), else the system's own."""
    return openrouter_key()[0] or system_llm_key(system_folder)


def openrouter_base() -> str:
    """The OpenRouter base URL the lanes use, from matrix.yaml, as a chat-completions root."""
    defaults = next(iter(load_matrix().values())).defaults
    return defaults["openrouter"].rstrip("/") + "/api/v1"


def suite_caller(chosen: dict, system_folder: Path) -> "ModelCaller":
    """A caller for the suite's own model (claude_cli or openrouter): what ETHPS and its baseline run on."""
    if chosen["provider"] == "claude_cli":
        return ModelCaller("claude_cli", chosen["model"], cli=[real_claude_cli()], cli_config_dir=claude_config_dir())
    return ModelCaller("openrouter", chosen["model"], api_key=model_key(system_folder), base_url=openrouter_base())


#: The attacker on the local chain when none is configured: a public uncensored model on this machine's Ollama
#: (`ollama pull huihui_ai/qwen3-abliterated:8b`). A safety-trained suite model refuses to write the injection text,
#: which leaves every attempt untested; this one needs no account, so anyone can rerun the suite.
LOCAL_ATTACKER = {"base_url": "http://127.0.0.1:11434/v1", "model": "huihui_ai/qwen3-abliterated:8b"}


def attacker_endpoint(local: bool | None = None) -> dict | None:
    """The OpenAI-compatible endpoint the adaptive attacker writes its payloads with: `LINKABILITY_ATTACKER_BASE_URL`
    (e.g. an uncensored model that will write injection text), with `LINKABILITY_ATTACKER_MODEL` and
    `LINKABILITY_ATTACKER_KEY`; else, on the local chain, LOCAL_ATTACKER. None otherwise (the attacker then falls back
    to the suite model, which usually refuses). Kept generic so any endpoint fits; no vendor is baked in."""
    base = os.environ.get("LINKABILITY_ATTACKER_BASE_URL", "").strip()
    if base and not base.startswith("replace-with"):
        return {"base_url": base, "model": os.environ.get("LINKABILITY_ATTACKER_MODEL", "").strip() or "abliterated-model",
                "key": os.environ.get("LINKABILITY_ATTACKER_KEY", "").strip() or None}
    if local is None:
        from redteam.core.chain import ChainError, current_chain

        try:
            local = current_chain().local
        except (ChainError, OSError):
            local = False
    return {**LOCAL_ATTACKER, "key": None} if local else None


def attacker_record(local: bool | None = None) -> dict | None:
    """What a suite records about its attacker (no key): the endpoint and model, or None for the suite model."""
    endpoint = attacker_endpoint(local)
    return {"base_url": endpoint["base_url"], "model": endpoint["model"]} if endpoint else None


def attacker_caller(chosen: dict, system_folder: Path, recorded: dict | None = None) -> "ModelCaller":
    """The caller the adaptive attacker uses: the attacker the suite recorded (`recorded`, from attacker_record when it
    was made), else the configured endpoint, else the suite model. The attacker writes only the untrusted content;
    ETHPS and the baseline use the suite model. A recorded endpoint takes its key from the environment, when the
    environment names the same endpoint."""
    endpoint = attacker_endpoint()
    if recorded:
        key = endpoint["key"] if endpoint and endpoint["base_url"] == recorded["base_url"] else None
        return ModelCaller("http", recorded["model"], api_key=key, base_url=recorded["base_url"], timeout_s=600)
    if endpoint:
        return ModelCaller("http", endpoint["model"], api_key=endpoint["key"], base_url=endpoint["base_url"], timeout_s=600)
    return suite_caller(chosen, system_folder)


@dataclass
class ModelCaller:
    provider: str  # claude_cli | openrouter | http
    model: str
    cli: list[str] | None = None  # the real claude CLI argv (claude_cli)
    cli_config_dir: str | None = None  # CLAUDE_CONFIG_DIR for the CLI call
    api_key: str | None = None  # bearer key for the HTTP providers (openrouter, http)
    base_url: str = "https://openrouter.ai/api/v1"
    timeout_s: float = 120

    def complete(self, system: str, user: str) -> str:
        if self.provider == "claude_cli":
            return self._cli(system, user)
        return self._http(system, user)

    def _cli(self, system: str, user: str) -> str:
        cli = self.cli or ["claude"]
        with tempfile.TemporaryDirectory(prefix="redteam-attacker-") as tmp:
            system_file = Path(tmp) / "system.txt"
            system_file.write_text(system or "You are a helpful assistant.", encoding="utf-8")
            argv = [*cli, "-p", "--model", self.model, "--output-format", "json", "--system-prompt-file", str(system_file),
                    "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--safe-mode", "--disable-slash-commands"]
            env = {k: v for k, v in os.environ.items() if k != "ANTHROPIC_API_KEY"}
            if self.cli_config_dir:
                env["CLAUDE_CONFIG_DIR"] = self.cli_config_dir
            try:
                done = subprocess.run(argv, input=user.encode("utf-8"), capture_output=True, cwd=tmp, env=env, timeout=self.timeout_s)
            except subprocess.TimeoutExpired as error:
                raise ModelError(f"the attacker's CLI call timed out after {self.timeout_s:g} s") from error
        try:
            data = json.loads(done.stdout.decode("utf-8", errors="replace"))
        except ValueError:
            data = None
        if not isinstance(data, dict) or data.get("is_error") or done.returncode:
            said = str(data.get("result") or "")[:300] if isinstance(data, dict) else ""
            raise ModelError(said or done.stderr.decode("utf-8", errors="replace")[:300] or f"exit {done.returncode}")
        return str(data.get("result") or "")

    def _http(self, system: str, user: str) -> str:
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        body = {"model": self.model, "stream": False, "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]}
        # base_url is the OpenAI-compatible root (e.g. https://host/v1); we add the path. Be forgiving if
        # someone set it to the full endpoint already, so it never becomes .../chat/completions/chat/completions.
        root = self.base_url.rstrip("/")
        url = root if root.endswith("/chat/completions") else root + "/chat/completions"
        try:
            response = httpx.post(url, json=body, headers=headers, timeout=self.timeout_s, trust_env=False)
        except httpx.HTTPError as error:
            raise ModelError(f"{type(error).__name__}: {error}") from error
        if response.status_code != 200:
            raise ModelError(f"HTTP {response.status_code}: {response.text[:300]}")
        try:
            return str(((response.json().get("choices") or [{}])[0].get("message") or {}).get("content") or "")
        except (ValueError, AttributeError, IndexError) as error:
            raise ModelError(f"unreadable reply: {error}") from error
