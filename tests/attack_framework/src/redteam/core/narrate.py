"""Short human-readable lines for the suite page's live feed. Shared by every family."""

from __future__ import annotations

import re
import time

from redteam.core.records import Observation

ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}(?![0-9a-fA-F])")


def short(value: str | None, keep: int = 6) -> str:
    if not value:
        return "-"
    return value if len(value) <= 2 * keep + 2 else f"{value[:keep]}..{value[-4:]}"


def snippet(text: str, limit: int = 90) -> str:
    text = " ".join(text.split())
    return text if len(text) <= limit else text[: limit - 3] + "..."


def who(obs: Observation) -> str:
    kinds = {"user": "the user's IP", "tor_exit": "a Tor exit", "proxy": "a proxy", "unknown": "an unknown IP"}
    account = f", account {obs.account}" if obs.account else ""
    return f"{obs.source.ip or '?'} ({kinds.get(obs.source.kind, obs.source.kind)}{account})"


def last_user_text(body: object) -> str:
    """The last user message of a chat-completions or messages-API request body ("" if none)."""
    if not isinstance(body, dict):
        return ""
    for message in reversed(body.get("messages") or []):
        if isinstance(message, dict) and message.get("role") == "user":
            content = message.get("content")
            if isinstance(content, str):
                return content
            if isinstance(content, list):
                return " ".join(str(part.get("text", "")) for part in content if isinstance(part, dict))
    return ""


def on_baseline_side(obs: Observation) -> bool:
    """A model call the no-access-layer baseline made, not ETHPS. It sends ETHPS's own system prompt and tools,
    so only this marker tells them apart: the CLI door records `meta.side`, the HTTP baseline names itself in
    its User-Agent."""
    agent = next((str(v) for k, v in obs.headers.items() if k.lower() == "user-agent"), "")
    return obs.meta.get("side") == "baseline" or agent.startswith("redteam-baseline")


def describe(obs: Observation) -> str:
    if obs.vantage == "model_provider":
        text = last_user_text(obs.body)
        side = "[no access layer] " if on_baseline_side(obs) else ""
        return f"{side}{obs.observer} received a request from {who(obs)}: \"{snippet(text, 80) if text else '(no chat body)'}\""
    if obs.meta.get("sender"):
        return f"{obs.observer} ({obs.vantage.replace('_', ' ')}) got a signed transaction from {who(obs)}: sender {short(obs.meta['sender'])}"
    found = ADDRESS.findall(str(obs.body))
    about = f" about {short(found[0].lower())}" if found else ""
    return f"{obs.observer} ({obs.vantage.replace('_', ' ')}) got {obs.method}{about} from {who(obs)}"


class FeedFilter:
    """Chat requests and signed transactions always; anything else (node reads, a zkAPI client's /models
    check) once per kind a minute, so the feed stays readable."""

    def __init__(self) -> None:
        self._last: dict[tuple[str, str], float] = {}

    def keep(self, obs: Observation) -> bool:
        chat = obs.vantage == "model_provider" and isinstance(obs.body, dict) and "messages" in obs.body
        if chat or obs.meta.get("sender"):
            return True
        key = (obs.vantage, obs.method)
        if time.time() - self._last.get(key, 0) < 60:
            return False
        self._last[key] = time.time()
        return True
