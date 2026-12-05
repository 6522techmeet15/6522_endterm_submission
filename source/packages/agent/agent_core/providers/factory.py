"""Builds providers. The one place that joins local_models/ (runtime) and providers/.

An agent names its model with a `ModelChoice`; config.spec_for() turns it into a provider spec and
build() makes the provider. A `ProviderPool` creates one provider per choice, on first use, shared
by every agent that names the same choice.
"""

from __future__ import annotations

import threading
from collections.abc import Callable

from agent_core import settings
from agent_core.providers.base import Provider
from agent_core.providers.claude_cli import ClaudeCliProvider
from agent_core.providers.config import (
    AnthropicSpec,
    ClaudeCliSpec,
    FallbackSpec,
    HttpSpec,
    LaneSpec,
    ModelChoice,
    ProviderSpec,
    StartLocalSpec,
    spec_for,
)
from agent_core.providers.fallback import FallbackProvider
from agent_core.providers.http_model import HttpModelProvider
from agent_core.providers.lanes import LaneProvider
from agent_core.providers.local_models.discovery import LocalModel
from agent_core.providers.local_models.runtime import Runtime


def build(spec: ProviderSpec) -> tuple[Provider, Runtime | None]:
    """The provider for `spec`, plus the Runtime if a server was started for it.

    The caller owns both: `await provider.aclose()`, then `runtime.shutdown()` if not None.
    Blocking while a server starts: call it via asyncio.to_thread from async code.
    """
    match spec:
        case HttpSpec():
            provider = HttpModelProvider(
                spec.base_url, spec.model, spec.api, num_ctx=spec.num_ctx, timeout=spec.timeout,
                api_key=spec.api_key, think=spec.think, name=spec.name, gateway=spec.gateway,
                chat_path=spec.chat_path, dialect=spec.dialect,
                local=spec.local,
                keep_alive_min=settings.get("model.local.keep_alive_min") if spec.local else 0,
            )  # fmt: skip
            return provider, None
        case LaneSpec():
            return LaneProvider({lane: build(each)[0] for lane, each in spec.lanes}), None
        case FallbackSpec():
            main, _ = build(spec.main)
            local, runtime = build(spec.local)
            return FallbackProvider(main, local), runtime
        case StartLocalSpec():
            runtime = Runtime(spec.llama_server, ctx_size=spec.ctx_size)
            return local_provider(spec.model, runtime, spec.think), runtime
        case AnthropicSpec():
            # The anthropic SDK is imported only when that provider is used.
            from agent_core.providers.anthropic_llm import AnthropicProvider

            return AnthropicProvider(
                spec.model, spec.api_key, spec.effort, timeout=spec.timeout
            ), None
        case ClaudeCliSpec():
            provider = ClaudeCliProvider(
                spec.model, spec.effort, spec.cli, spec.config_dir, timeout=spec.timeout
            )
            return provider, None


def provider_for(choice: ModelChoice) -> tuple[Provider, Runtime | None]:
    """build(spec_for(choice)). Call it after settings.load_dotenv(); blocking while a server starts."""
    return build(spec_for(choice))


def local_provider(
    model: LocalModel, runtime: Runtime, think: bool | None = None
) -> HttpModelProvider:
    """Start (or reuse) a server for `model` and return a provider for it.

    Blocking while the server starts and the model loads: call it via asyncio.to_thread from
    async code.
    """
    endpoint = runtime.ensure_running(model)
    return HttpModelProvider(
        endpoint.base_url, endpoint.model, endpoint.api, num_ctx=runtime.ctx_size, think=think,
        api_key=endpoint.api_key, timeout=float(settings.get("model.timeout_s")),
        name="Ollama" if endpoint.api == "ollama" else "llama-server", local=True,
        keep_alive_min=settings.get("model.local.keep_alive_min"),
    )  # fmt: skip


class ProviderPool:
    """One provider per ModelChoice, created on first use and shared by every agent naming it.

    Every provider it hands out is behind the secret gate (llm_guardrails/secret_gate.py): whatever a caller
    sends, no key or seed phrase reaches a model (AU-002).

    `get` is blocking while a server starts. The pool owns what it created: `await aclose()`
    closes every provider and stops every server it started.
    """

    def __init__(
        self,
        resolve: Callable[[ModelChoice], tuple[Provider, Runtime | None]] = provider_for,
    ) -> None:
        self._resolve = resolve
        self._providers: dict[ModelChoice, Provider] = {}
        self._runtimes: list[Runtime] = []
        self._lock = threading.Lock()  # guards the dicts and lists; never held while resolving
        self._choice_locks: dict[ModelChoice, threading.Lock] = {}

    def get(self, choice: ModelChoice) -> Provider:
        with self._lock:
            if choice in self._providers:
                return self._providers[choice]
            choice_lock = self._choice_locks.setdefault(choice, threading.Lock())
        # Starting a server can take minutes. Only callers of this same choice wait (so it starts
        # once); other choices, already started or not, are not held up.
        with choice_lock:
            with self._lock:
                if choice in self._providers:
                    return self._providers[choice]
            provider, runtime = self._resolve(choice)
            # Imported here: llm_guardrails imports agent_core, which must load first.
            from llm_guardrails.secret_gate import gated

            provider = gated(provider)
            with self._lock:
                self._providers[choice] = provider
                if runtime is not None:
                    self._runtimes.append(runtime)
            return provider

    def forget(self, choices: Callable[[ModelChoice], bool]) -> list[Provider]:
        """Drops the providers of the matching choices (their key changed), so the next get builds them again.
        Returns them for the caller to close. Servers they started keep running until aclose."""
        with self._lock:
            gone = [c for c in self._providers if choices(c)]
            return [self._providers.pop(c) for c in gone]

    async def aclose(self) -> None:
        """Close every provider, then stop every server, even if some of that fails. Once everything
        was attempted, one failure is raised as it is, and several together as an ExceptionGroup, so
        none is lost (#354)."""
        with self._lock:
            providers, runtimes = list(self._providers.values()), list(self._runtimes)
            self._providers.clear()
            self._runtimes.clear()
        errors: list[Exception] = []
        for provider in providers:
            try:
                await provider.aclose()
            except Exception as e:  # noqa: BLE001 - keep going, so every server still stops
                errors.append(e)
        for runtime in runtimes:
            try:
                runtime.shutdown()
            except Exception as e:  # noqa: BLE001
                errors.append(e)
        if len(errors) == 1:
            raise errors[0]
        if errors:
            raise ExceptionGroup(f"{len(errors)} model providers or servers failed to close", errors)
