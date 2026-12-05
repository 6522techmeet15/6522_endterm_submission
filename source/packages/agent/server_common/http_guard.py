"""The request checks every local HTTP server here runs first: the chat server (packages/agent/
server.py) and the document reader (packages/security/document_reader/reader/server.py). The MCP
bridge (apps/mcp/server.ts) has the TypeScript copy, checkBridgeRequest.

Any website the user has open can make the browser send requests to 127.0.0.1, so a request must:

- name this server by a loopback name and its own port in the Host header. That stops DNS
  rebinding: a page on evil.example that re-points its name to 127.0.0.1 makes same-origin
  requests, which carry no Origin header on GET, but their Host is still evil.example;
- come from an allowed page if it has an Origin header (no Origin: curl, tests, other servers);
- carry the server's shared token, compared in constant time (not possible on a CORS preflight).

Each server turns a refusal into its own response format; these functions only decide.

The data both languages must agree on (the loopback names, the JSON media type) is read from
packages/contracts/http-guard/rules.json, and both test suites run cases.json next to it, so the
Python and TypeScript guards cannot drift apart. Only the servers import this module, never the
document reader's sandboxed worker (whose image does not carry that folder).
"""

from __future__ import annotations

import hmac
import json
from collections.abc import Collection
from email.message import Message
from pathlib import Path
from typing import Literal

RULES_FILE = Path(__file__).resolve().parents[2] / "contracts" / "http-guard" / "rules.json"
_RULES = json.loads(RULES_FILE.read_text(encoding="utf-8"))
#: Names the browser may use for a local server in the Host header (with the server's port).
LOOPBACK_HOSTNAMES: tuple[str, ...] = tuple(_RULES["loopbackHostnames"])
JSON_MEDIA_TYPE: str = _RULES["jsonMediaType"]

Refusal = Literal["host", "origin", "token"]


def host_allowed(host: str | None, port: int) -> bool:
    return (host or "").strip().lower() in {f"{name}:{port}" for name in LOOPBACK_HOSTNAMES}


def origin_allowed(origin: str | None, allowed: Collection[str]) -> bool:
    """No Origin header (a non-browser client) passes; a browser page must be listed exactly."""
    return origin is None or origin in allowed


def token_matches(given: str | None, expected: bytes | None) -> bool:
    """`expected` None (token unset or too short) refuses everything."""
    if expected is None:
        return False
    # compare_digest takes the same time however much of the value matches.
    return hmac.compare_digest((given or "").encode("utf-8"), expected)


def media_type(content_type: str | None) -> str:
    """"application/json; charset=utf-8" -> "application/json"."""
    return (content_type or "").split(";", 1)[0].strip().lower()


def is_json(content_type: str | None) -> bool:
    return media_type(content_type) == JSON_MEDIA_TYPE


def check_request(
    headers: Message,
    *,
    port: int,
    origins: Collection[str],
    token_header: str,
    token: bytes | None,
    needs_token: bool = True,
) -> Refusal | None:
    """The first check a request fails, or None. In this order, so a foreign page is told about
    its address before anything about tokens. Pass needs_token=False for a CORS preflight."""
    if not host_allowed(headers.get("Host"), port):
        return "host"
    if not origin_allowed(headers.get("Origin"), origins):
        return "origin"
    if needs_token and not token_matches(headers.get(token_header), token):
        return "token"
    return None
