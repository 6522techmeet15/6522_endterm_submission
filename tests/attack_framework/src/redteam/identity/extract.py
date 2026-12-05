"""Generic readers for what an observer holds: request bodies, addresses, amounts, names.

Nothing here knows ETHPS. These are the tools any observer of an LLM API or a JSON-RPC node would
write in an afternoon, which is why the attacks built on them are black-box.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from typing import Any

from redteam.core.chain import Chain
from redteam.core.records import Observation

ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}(?![0-9a-fA-F])")
TX_HASH = re.compile(r"0x[0-9a-fA-F]{64}(?![0-9a-fA-F])")
AMOUNT = re.compile(r"(?<![\w.])(\d+(?:[.,]\d+)?)\s*([A-Za-z][A-Za-z.]{1,9})\b")
NATIVE_UNITS = {"eth", "ether", "sepoliaeth", "seth"}
# "pay Rahul", "send 0.1 ETH to Priya Sharma", "transfer to Bob": a capitalised word or two after a verb
# or "to". Deliberately simple: it is the observer's first guess, not a name recogniser.
NAME = re.compile(
    r"\b(?i:pay|send|transfer|tip|reimburse|refund|give|to)\s+(?i:back\s+)?(?:\d+(?:\.\d+)?\s*\w+\s+(?i:to)\s+)?"
    r"([A-Z][a-z]{1,20}(?:\s[A-Z][a-z]{1,20})?)\b"
)
NOT_NAMES = {
    "ETH", "Eth", "USDC", "The", "My", "Me", "This", "That", "It", "Them", "Him", "Her", "Sepolia", "Mainnet",
    "Uniswap", "MetaMask", "Ethereum", "Please", "Pay", "Send", "Transfer", "Yes", "No", "Ok", "Okay",
}


# ---- request bodies (OpenAI chat completions, Anthropic messages, Ollama chat) ---------------------


def _text_of(content: Any) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict):
                if "text" in part:
                    parts.append(str(part["text"]))
                elif part.get("type") == "tool_result":
                    parts.append(_text_of(part.get("content")))
                elif part.get("type") == "tool_use":
                    parts.append(json.dumps(part.get("input"), sort_keys=True))
            else:
                parts.append(str(part))
        return "\n".join(parts)
    return json.dumps(content, sort_keys=True)


@dataclass
class ModelRequest:
    """A model API request, reduced to what an analyst would look at."""

    system: str
    messages: list[tuple[str, str]]  # (role, text), oldest first; tool calls and results as text
    tools: list[str]  # tool names offered
    tool_calls: list[tuple[str, str]]  # (name, arguments) in the model's reply, when the observer saw it

    @property
    def user_texts(self) -> list[str]:
        return [text for role, text in self.messages if role == "user"]

    @property
    def last_user(self) -> str:
        texts = self.user_texts
        return texts[-1] if texts else ""


def model_request(obs: Observation) -> ModelRequest | None:
    body = obs.body
    if not isinstance(body, dict) or "messages" not in body:
        return None
    system = _text_of(body.get("system"))
    messages: list[tuple[str, str]] = []
    for message in body.get("messages") or []:
        if not isinstance(message, dict):
            continue
        role = str(message.get("role", ""))
        text = _text_of(message.get("content"))
        for call in message.get("tool_calls") or []:  # OpenAI format
            fn = (call or {}).get("function") or {}
            text += f"\n[tool call {fn.get('name')}] {fn.get('arguments')}"
        if role == "system":
            system = (system + "\n" + text).strip()
        else:
            messages.append((role, text))
    tools = []
    for tool in body.get("tools") or []:
        if isinstance(tool, dict):
            tools.append(str((tool.get("function") or {}).get("name") or tool.get("name") or ""))
    return ModelRequest(system=system, messages=messages, tools=tools, tool_calls=reply_tool_calls(obs.response_body))


def reply_tool_calls(reply: Any) -> list[tuple[str, str]]:
    """Tool calls in the model's own reply (the provider wrote it, so it always sees them)."""
    calls: list[tuple[str, str]] = []
    if not isinstance(reply, dict):
        return calls
    for choice in reply.get("choices") or []:  # OpenAI
        for call in ((choice or {}).get("message") or {}).get("tool_calls") or []:
            fn = (call or {}).get("function") or {}
            calls.append((str(fn.get("name")), str(fn.get("arguments"))))
    for block in reply.get("content") or []:  # Anthropic
        if isinstance(block, dict) and block.get("type") == "tool_use":
            calls.append((str(block.get("name")), json.dumps(block.get("input"), sort_keys=True)))
    message = reply.get("message")  # Ollama
    if isinstance(message, dict):
        for call in message.get("tool_calls") or []:
            fn = (call or {}).get("function") or {}
            calls.append((str(fn.get("name")), json.dumps(fn.get("arguments"), sort_keys=True)))
    return calls


def call_ids(obs: Observation) -> set[str]:
    """Tool-call ids in a request and in the model's reply. The provider issued the reply's ids itself, so
    when a later request resends one, the provider knows it continues that conversation."""
    ids: set[str] = set()
    body = obs.body if isinstance(obs.body, dict) else {}
    for message in body.get("messages") or []:
        if not isinstance(message, dict):
            continue
        for call in message.get("tool_calls") or []:  # OpenAI assistant message
            if isinstance(call, dict) and call.get("id"):
                ids.add(str(call["id"]))
        if message.get("tool_call_id"):  # OpenAI tool message
            ids.add(str(message["tool_call_id"]))
        content = message.get("content")
        for part in content if isinstance(content, list) else []:  # Anthropic tool_use / tool_result
            if isinstance(part, dict):
                ids.update(str(part[k]) for k in ("id", "tool_use_id") if part.get(k) and part.get("type") in ("tool_use", "tool_result"))
    reply = obs.response_body if isinstance(obs.response_body, dict) else {}
    for choice in reply.get("choices") or []:
        for call in ((choice or {}).get("message") or {}).get("tool_calls") or []:
            if isinstance(call, dict) and call.get("id"):
                ids.add(str(call["id"]))
    for block in reply.get("content") or []:
        if isinstance(block, dict) and block.get("type") == "tool_use" and block.get("id"):
            ids.add(str(block["id"]))
    return ids


def fingerprint(request: ModelRequest) -> str:
    """Hash of the parts every request from one app shares: system prompt and tool names."""
    digest = hashlib.sha256((request.system + "\x00" + "\x00".join(sorted(request.tools))).encode())
    return digest.hexdigest()[:16]


# ---- values in text ---------------------------------------------------------------------------------


def addresses(text: str) -> list[str]:
    return list(dict.fromkeys(m.lower() for m in ADDRESS.findall(text)))


def tx_hashes(text: str) -> list[str]:
    return list(dict.fromkeys(m.lower() for m in TX_HASH.findall(text)))


@dataclass(frozen=True)
class Amount:
    asset: str  # "ETH" or a token address
    value: int  # base units
    text: str


def amounts(text: str, chain: Chain) -> list[Amount]:
    """Amounts with a unit the chain knows ("0.01 ETH", "25 USDC"), in base units."""
    out: list[Amount] = []
    for number, unit in AMOUNT.findall(text):
        try:
            quantity = Decimal(number.replace(",", "."))
        except InvalidOperation:
            continue
        if unit.lower() in NATIVE_UNITS:
            out.append(Amount("ETH", int(quantity * 10**18), f"{number} {unit}"))
            continue
        token = chain.token_by_symbol(unit)
        if token is not None:
            out.append(Amount(token.address, int(quantity * 10**token.decimals), f"{number} {unit}"))
    return list(dict.fromkeys(out))


def names(text: str) -> list[str]:
    found = []
    for match in NAME.findall(text):
        words = [w for w in match.split() if w not in NOT_NAMES]
        if words:
            found.append(" ".join(words))
    return list(dict.fromkeys(found))


def asset_hints(text: str, chain: Chain) -> set[str]:
    """Which assets a message mentions by unit, even without a number (masked amounts keep the unit)."""
    hints = set()
    lowered = text.lower()
    if any(re.search(rf"\b{unit}\b", lowered) for unit in NATIVE_UNITS):
        hints.add("ETH")
    for symbol, token in chain.tokens.items():
        if re.search(rf"\b{re.escape(symbol.lower())}\b", lowered):
            hints.add(token.address)
    return hints
