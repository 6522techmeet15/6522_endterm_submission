"""The networks the app knows: packages/contracts/networks/networks.json, also read by the page
(packages/shared/config/network-data.ts), which checks every field. Python reads only what it needs:
a network's public node, explorer and tokens, and every listed token's symbol.

The page picks its network (the user can switch it there without a restart) and names it in every request
that depends on it (`?network=<key>`); network_for checks that key. ethps.toml network.name is only the network
a new page starts on and the one network.rpc_url belongs to."""

from __future__ import annotations

import json
from functools import lru_cache
from typing import Any

from agent_core.settings import REPO_ROOT

NETWORKS_FILE = REPO_ROOT / "packages" / "contracts" / "networks" / "networks.json"


@lru_cache(maxsize=1)
def networks() -> dict[str, dict[str, Any]]:
    return json.loads(NETWORKS_FILE.read_text(encoding="utf-8"))["networks"]


#: What the page gets for a request without a listed network (the page always sends its own).
UNKNOWN_NETWORK_MESSAGE = "The page asked about a network ETHPS does not know, so nothing was done. Reload the page and try again."


class UnknownNetworkError(ValueError):
    """A request named no network, or one networks.json does not list. The message is safe to show."""

    def __init__(self) -> None:
        super().__init__(UNKNOWN_NETWORK_MESSAGE)


def network_for(key: object) -> str:
    """The request's network key, when networks.json lists it; else UnknownNetworkError."""
    if not isinstance(key, str) or key not in networks():
        raise UnknownNetworkError
    return key


def network(key: str) -> dict[str, Any]:
    """The entry for a listed key (network_for, or ethps.toml network.name, which settings checked)."""
    return networks()[key]


def token_words() -> set[str]:
    """Every listed token's symbol, lower-case, on every network ("usdc.aave" also as "usdc"). Names are
    left out: their words ("test", "circle", "wrapped") are ordinary words a reason may hold."""
    words: set[str] = set()
    for entry in networks().values():
        for token in entry.get("tokens", []):
            symbol = token["symbol"].lower()
            words.update({symbol, symbol.split(".")[0]})
    return words
