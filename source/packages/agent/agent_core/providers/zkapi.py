"""Is the zkAPI client there, and which models does it serve? One cheap look at `{base_url}/models`, for
/health and the page.

ETHPS cannot tell what listens at `model.zkapi.base_url` (zkapi.md), but it can tell that something does
not answer like an OpenAI-compatible server: nothing listens, or a Docker container or another program
answers with a web page. Without this, such a client only shows as a slow answer from the local model.
"""

from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from urllib.parse import urlsplit

import httpx

from agent_core import net_log, settings
from agent_core.providers.config import zkapi_clients
from agent_core.providers.egress import PROXY_FAILURES, describe_route, load_egress, proxy_answers

#: How long a result is kept: the page asks /health every few seconds while it is open.
_KEEP_S = 5.0
_TIMEOUT_S = 2.0
_last: tuple[float, str, dict[str, str]] | None = None  # (when, the clients asked, each lane's status)


@dataclass(frozen=True)
class ClientCheck:
    """What check_client found: the status, and the model ids the client listed (only with "ok")."""

    status: str
    models: tuple[str, ...] = ()


#: Each address's last complete answer. zkapi-clientd builds its /models answer from zkAPI's catalog, fetched over
#: the internet on every call, so it often takes over two seconds while the client itself runs. A check that times
#: out after the client took the connection keeps that answer instead of reporting the client as gone.
_answered: dict[str, ClientCheck] = {}


def check_client(base_url: str) -> ClientCheck:
    """The status is "ok", "unreachable" (connection refused, timeout), "wrong" (it answered, but not like an
    OpenAI-compatible server: an error status, a web page, or JSON without a `data` list) or
    "private_connection" (a client on another machine, and the proxy does not answer: the page's
    private-connection note says so, not "start zkapi-clientd"). A client on another machine is asked
    through LLM_PROXY_URL like the chat requests, so it never sees this computer's address, and never
    directly when the proxy cannot be used (#260). A client that took the connection but did not answer
    within the time keeps its last complete answer (_answered); with none yet it counts as "unreachable"."""
    url = base_url.rstrip("/") + "/models"
    check = _ask(base_url, url)
    if check is None:
        return _answered.get(url, ClientCheck("unreachable"))
    _answered[url] = check
    return check


def _ask(base_url: str, url: str) -> ClientCheck | None:
    """check_client's question: None when the client took the connection and did not answer in time."""
    proxy = load_egress().proxy_for(urlsplit(base_url).hostname, "model")  # none for a client on this machine
    try:
        # trust_env off: only LLM_PROXY_URL chooses the route, as for the chat requests.
        with httpx.Client(timeout=_TIMEOUT_S, proxy=proxy, trust_env=False,
                          event_hooks=net_log.hooks("zkAPI client check", describe_route(proxy), sync=True)) as http:
            response = http.get(url, headers={"Authorization": "Bearer zkapi"})
    except PROXY_FAILURES:
        # Through a proxy that answers, the client itself did not: the proxy works, as far as this can tell.
        return ClientCheck("private_connection" if proxy and not proxy_answers(proxy) else "unreachable")
    except httpx.ReadTimeout:
        return None
    except httpx.HTTPError:
        return ClientCheck("unreachable")
    if response.status_code != 200:
        return ClientCheck("wrong")
    try:
        data = response.json().get("data")
    except (ValueError, AttributeError):
        return ClientCheck("wrong")
    if not isinstance(data, list):
        return ClientCheck("wrong")
    return ClientCheck("ok", tuple(m["id"] for m in data if isinstance(m, dict) and isinstance(m.get("id"), str)))


#: Which status /health reports when the clients differ: one that does not answer, or answers wrongly, before a
#: private connection that is down (the page stays quiet about that one), before "ok".
_RANK = {"unreachable": 0, "wrong": 1, "private_connection": 2, "ok": 3}


def check_clients(clients: dict[str, str]) -> dict[str, ClientCheck]:
    """check_client for each lane's client ({lane: base}, config.zkapi_clients), at its {base}/v1, at once:
    each check can take up to two seconds."""
    with ThreadPoolExecutor(max_workers=len(clients)) as pool:
        checks = dict(zip(clients, pool.map(lambda base: check_client(base + "/v1"), clients.values())))
    return checks


def client_status() -> dict[str, object] | None:
    """For /health: None unless the chat model is zkapi, else {"client": the status, "fallback": "local"|"none"}.
    With a client per kind of call (route_base_url, judge_base_url, #298) every one is asked: "client" is the
    worst status (_RANK), "lane" the client it came from ("chat", "route" or "judge"), "clients" each lane's
    status, and in debug mode "urls" each lane's address (net_log.safe_url)."""
    global _last
    if settings.get("model.provider") != "zkapi":
        return None
    clients = zkapi_clients()
    key = repr(sorted(clients.items()))
    if _last is None or _last[1] != key or time.monotonic() - _last[0] > _KEEP_S:
        statuses = {lane: check.status for lane, check in check_clients(clients).items()}
        _last = (time.monotonic(), key, statuses)  # after the checks: a slow round must not be stale on arrival
    statuses = _last[2]
    lane = min(statuses, key=lambda name: _RANK.get(statuses[name], 0))
    out: dict[str, object] = {"client": statuses[lane], "fallback": settings.get("model.zkapi.fallback")}
    if len(clients) > 1:
        out |= {"lane": lane, "clients": dict(statuses)}
        if settings.get("app.debug"):
            out["urls"] = {name: net_log.safe_url(url) for name, url in clients.items()}
    return out
