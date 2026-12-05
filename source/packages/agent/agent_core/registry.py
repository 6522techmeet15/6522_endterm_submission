"""The app's agents by name. Each is built on first use and then reused."""

import threading
from collections.abc import Callable, Iterable

from agent_core.agent import Agent, AgentConfig
from agent_core.providers.base import GenerateParams, Provider
from agent_core.providers.config import ModelChoice
from agent_core.providers.factory import ProviderPool


class AgentRegistry:
    """Holds the application's agent configs and builds an Agent for a name on first use.

    The configs are passed in; agent_core never imports them. `get` is blocking the first
    time an agent's model needs a server started.
    """

    def __init__(
        self,
        configs: Iterable[AgentConfig],
        providers: ProviderPool,
        *,
        default_params: GenerateParams | None = None,  # app-wide settings; each config overrides
    ) -> None:
        self._configs: dict[str, AgentConfig] = {}
        for config in configs:
            if config.name in self._configs:
                raise ValueError(f"two agents are named {config.name!r}")
            self._configs[config.name] = config
        self._providers = providers
        self._default_params = default_params
        self._agents: dict[tuple[str, ModelChoice | None, str], Agent] = {}
        self._lock = threading.Lock()

    def names(self) -> list[str]:
        return list(self._configs)

    def describe(self) -> list[dict[str, str]]:
        """Name and description of every agent, for listings and (later) routing."""
        return [{"name": c.name, "description": c.description} for c in self._configs.values()]

    def config(self, name: str) -> AgentConfig:
        try:
            return self._configs[name]
        except KeyError:
            raise KeyError(f"no agent named {name!r}; available: {self.names()}") from None

    def get(
        self, name: str, model: ModelChoice | None = None, params: GenerateParams | None = None
    ) -> Agent:
        """The agent `name`, on its own model, or on `model` (a chat's choice in the page's model
        picker) with `params` over its settings (that choice's effort or thinking). One Agent is kept
        per combination; agents keep no conversation, so sharing one is safe."""
        config = self.config(name)
        key = (name, model, params.model_dump_json(exclude_unset=True) if params else "")
        with self._lock:
            if key in self._agents:
                return self._agents[key]
        # Not under the lock: getting the provider may start a server, and lookups of agents
        # that are already built must not wait for that. The pool starts each model only once.
        provider = self._providers.get(model or config.model)
        base = self._default_params or GenerateParams()
        if params is not None:
            base = base.model_copy(update=params.model_dump(exclude_unset=True))
        with self._lock:
            return self._agents.setdefault(key, Agent(config, provider, default_params=base))

    def forget(self, models: Callable[[ModelChoice], bool]) -> list[Provider]:
        """Drops the agents and providers of the matching models (their key changed), so the next get builds
        them again. Returns the dropped providers for the caller to close."""
        with self._lock:
            for key in [k for k in self._agents if models(k[1] or self._configs[k[0]].model)]:
                del self._agents[key]
        return self._providers.forget(models)
