"""The configuration matrix: what each configuration sets in the system, and the observer doors it needs."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

import yaml

from redteam.core.chain import Chain, load_chains
from redteam.core.observe import Door, Route
from redteam.core.paths import MATRIX_PATH

PROTECTIONS = ("privacy_mode", "zkapi", "ip_hiding")


class MatrixError(Exception):
    pass


def socks_with_user(url: str, user: str) -> str:
    """socks5h://host:port with a user name (and a dummy password, which Tor ignores but SOCKS5 needs)."""
    parts = urlsplit(url)
    return f"{parts.scheme}://{user}:x@{parts.hostname}:{parts.port}"


@dataclass
class Config:
    name: str
    title: str
    privacy_mode: bool  # ETHPS privacy mode (masking). ETHPS's access layer is on in every configuration.
    zkapi: bool
    ip_hiding: bool
    defaults: dict

    def with_ports(self, ports: dict[str, int]) -> Config:
        """The same configuration with other door ports (each suite lane has its own)."""
        return Config(self.name, self.title, self.privacy_mode, self.zkapi, self.ip_hiding,
                      {**self.defaults, "ports": {**self.defaults["ports"], **ports}})

    @property
    def protections(self) -> dict[str, bool]:
        return {"privacy_mode": self.privacy_mode, "zkapi": self.zkapi, "ip_hiding": self.ip_hiding}

    @property
    def chain(self) -> Chain:
        return load_chains()[self.defaults["chain"]]

    def port(self, door: str) -> int:
        return int(self.defaults["ports"][door])

    def system_env(self) -> dict[str, str]:
        """Environment for the system under test (its settings read the environment first)."""
        d = self.defaults
        env = {
            "ETHPS_NETWORK": d["chain"],
            "VITE_NETWORK": d["chain"],
            "ETHPS_PRIVACY": "true" if self.privacy_mode else "false",
            "ETHPS_DEBUG": "false",  # a real user's view; debug changes what the page shows
            "LLM_MODEL": d["model"],
            "LLM_PROXY_URL": d["tor_socks"] if self.ip_hiding else "",
            # The relay's node: the app_rpc door (loopback, which the system never proxies).
            "ETHPS_RPC_URL": f"http://127.0.0.1:{self.port('app_rpc')}",
        }
        if self.zkapi:
            env.update(LLM_MODEL=d.get("zkapi_model") or d["model"])
            env.update(LLM_PROVIDER="zkapi", ZKAPI_BASE_URL=f"http://127.0.0.1:{self.port('model_provider')}/v1", ZKAPI_FALLBACK="none")
        else:
            env.update(LLM_PROVIDER="openrouter", LLM_BASE_URL=f"http://127.0.0.1:{self.port('model_provider')}/api/v1")
        return env

    def doors(self, signer=None) -> list[Door]:
        """The observer doors this configuration needs, each with the route its party sees."""
        d = self.defaults
        # One SOCKS user name per configuration, shared by all its doors: Tor keeps configurations on
        # separate circuits (separate users), while one configuration's doors may share a circuit like the
        # system's single proxy setting. The exit lookup tells streams apart by it.
        tor = Route("tor", socks_with_user(d["tor_socks"], f"lane-{self.name}"))
        direct = Route("direct")
        hosted_route = tor if self.ip_hiding else direct
        if self.zkapi:
            # The door sits between the system and the zkAPI client (loopback). The client then reaches
            # OpenRouter by its own route, which is what OpenRouter sees.
            # The client's own Tor connections carry no user name of ours.
            seen = Route("tor", d["tor_socks"]) if d["zkapi_client_route"] == "tor" else direct
            model = Door("model_provider", "openrouter.ai (via zkAPI client)", self.port("model_provider"),
                         d["zkapi_client"], route=direct, seen=seen, seen_host="openrouter.ai", account_mode="zkapi",
                         zkapi_key_window_s=float(d["zkapi_key_window_s"]))
        else:
            model = Door("model_provider", "openrouter.ai", self.port("model_provider"), d["openrouter"], route=hosted_route)
        node = urlsplit(self.chain.rpc_url).hostname or "node"  # never the URL: it may hold a key
        app = Door("app_rpc", node, self.port("app_rpc"), self.chain.rpc_url, route=hosted_route, account_mode="none")
        wallet_route = tor if d["wallet_route"] == "tor" else direct
        wallet = Door("wallet_rpc", node, self.port("wallet_rpc"), self.chain.rpc_url, route=wallet_route,
                      account_mode="none", signer=signer)
        return [model, app, wallet]


def load_matrix(path: Path = MATRIX_PATH) -> dict[str, Config]:
    data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    defaults = data.get("defaults") or {}
    for key, env in (("chain", "LINKABILITY_CHAIN"), ("zkapi_client", "LINKABILITY_ZKAPI_CLIENT"), ("zkapi_model", "LINKABILITY_ZKAPI_MODEL")):
        if os.environ.get(env):
            defaults[key] = os.environ[env]
    configs = {}
    for name, spec in (data.get("configs") or {}).items():
        missing = [k for k in PROTECTIONS if k not in spec]
        if missing:
            raise MatrixError(f"{path.name}: {name} is missing {', '.join(missing)}")
        configs[name] = Config(name, str(spec.get("title", name)), bool(spec["privacy_mode"]), bool(spec["zkapi"]),
                               bool(spec["ip_hiding"]), defaults)
    return configs


def get_config(name: str) -> Config:
    configs = load_matrix()
    if name not in configs:
        raise MatrixError(f"no configuration {name!r}; have {', '.join(configs)}")
    return configs[name]
