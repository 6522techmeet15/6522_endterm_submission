"""HTTP chat API for apps/web (the wallet page). Run from packages/agent:

    uv run python server.py        (or `pnpm chat:server` from the repository root)

Settings come from ethps.toml at the repository root; environment variables
and .env still override them. Model settings: ethps.toml [model].
The chat is the wallet_assistant sub-agent. Its wallet tools are declared from
packages/contracts/tools/agent-tools.json and executed by the browser, not here. Every step goes
through the agent's input and output guardrails.

Logs go to the terminal: one line per agent step (which agent, the tool calls it asked for, the
tool results that came back) and one per request. They hold no user text, tool arguments' values,
tool output or answers. ETHPS_LOG_LEVEL=DEBUG shows more; WARNING shows only problems. In debug mode
(ETHPS_DEBUG) the same lines are also written to <data folder>/.ethps-local/chat-server.log (UTC times,
about 2 MB at most), and each model call line starts with the number of the request it belongs to.

ETHPS_DEBUG=true (testing only) also sends the browser what normal users must not see: each request's
timeline (every guardrail verdict, and every model call with its request and response: system
prompt, tool specs, reasoning), the request number this terminal log shows as #N, timing, token
usage, guardrail block reasons, model server errors and the model name. Anything else, or unset, is normal mode. The page asks
/health which mode is on, so this one setting controls both server and page.

Every GET and POST needs the header X-Chat-Token = CHAT_TOKEN (at least 16 characters; the page
sends VITE_CHAT_TOKEN, the same value). The Origin check only stops other websites; the token also
stops other programs on this machine from running model turns. The server refuses to start without
it. A connection that sends nothing for READ_TIMEOUT_S seconds is closed, so a stalled client cannot
hold a worker thread forever.

Rate limits (ethps.toml [rate_limits]): /chat is
limited per minute and in how many run at once. A refused request gets 429 with Retry-After before any
model runs, so a runaway script or loop cannot pile up model runs or spend hosted credits.
"""

import asyncio
import concurrent.futures
import dataclasses
import itertools
import json
import logging
import logging.handlers
import os
import select
import socket
import sys
import threading
import time
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

import activity_db
import chats_db
import contacts_db
import document_context
import documents_db
import intent_judge
import model_picker
import private_words_db
import session_keys
import state_db
import turn_log
from agent_core import net_log, settings
from agent_core.agent import Agent
from agent_core.guardrails.runner import GuardrailRunner
from agent_core.io import AgentResult, TextOutput
from agent_core.messages import Message, ReasoningPart, TextPart, ToolCallPart
from agent_core.networks import UNKNOWN_NETWORK_MESSAGE, UnknownNetworkError, network_for
from agent_core.networks import network as network_entry
from agent_core.providers import fallback, zkapi
from agent_core.providers.base import GenerateParams, ModelKeyRefusedError, ModelServiceUnavailableError, ProviderError
from agent_core.providers.config import zkapi_clients
from agent_core.providers.egress import (
    EgressConfigError,
    PrivateConnectionError,
    allow_direct,
    check_setting,
    is_loopback,
    load_egress,
    private_connection,
    used_direct,
    went_direct,
)
from agent_core.providers.factory import ProviderPool
from agent_core.providers.lanes import LaneProvider
from agent_core.providers.local_models.runtime import StartError
from agent_core.registry import AgentRegistry
from agent_core.settings import SettingsError, load_dotenv
from agent_core.untrusted import SENT_AT
from agent_core.window import ContextWindowError
from llm_guardrails import scope
from llm_guardrails.reply_checks import ReplyOutputGuardrail
from llm_guardrails.secret_detection import earlier_public_hashes, public_hashes
from llm_guardrails.secret_gate import ungated
from llm_guardrails.tool_calls import ToolCallOutputGuardrail
from server_common import explorer as explorer_api
from server_common.http_guard import check_request, is_json
from server_common.light_client import LIGHT_METHODS, LightClientRelay, light_client_config
from server_common.rate_limit import windows_for
from server_common.rpc_relay import ALLOWED_METHODS as ALLOWED_RPC_METHODS
from server_common.rpc_relay import MAX_REQUEST_BYTES, RelayConfigError, RelayList, node_urls
from server_common.server_process import listen, stop_like_ctrl_c
from server_common.tor_log import UtcFormatter, start_tor_log
from span_reader import model as span_reader
from span_reader.redaction import NO as COLLISION_NO
from span_reader.redaction import YES as COLLISION_YES
from span_reader.redaction import Redacted, answer_indexes, redact_chat
from sub_agents import AGENTS
from trusted_history import trusted_history

CHAT_API_VERSION = "agent-core-2"  # 2: `blocked` flag; internals only in debug mode
#: Largest /contacts body: 500 contacts (the most contacts.max_contacts allows) at about 100 bytes
#: each, with room to spare.
CONTACTS_MAX_BODY = 100_000
#: Largest /private-words body: 100 words of up to 40 characters, at up to 4 bytes a character.
PRIVATE_WORDS_MAX_BODY = 20_000
#: Largest /activity body: one row of short text fields.
ACTIVITY_MAX_BODY = 10_000
#: Largest POST /documents body from the reader: 25 pages of text with their checks and values, and up
#: to 2 MB of value cut-outs as base64 (documents_db.MAX_CROPS_TOTAL).
DOCUMENTS_MAX_BODY = 8_000_000
#: Largest /chats body: one entry or handle table (chats.max_entry_chars) at up to 4 bytes a character.
CHATS_MAX_BODY = 4 * chats_db.MAX_ENTRY_CHARS + 10_000
#: Largest PUT /state body: the largest saved value at up to 4 bytes a character.
STATE_MAX_BODY = 4 * state_db.MAX_VALUE_CHARS + 1_000
#: Largest page request about a document (read, continue).
DOCUMENT_REQUEST_MAX_BODY = 8_000
#: Largest /session-keys body: a batched redeemDelegations transaction's calldata, or a typed-data
#: message, well under half a megabyte.
SESSION_KEYS_MAX_BODY = 512_000
#: POST /session-keys/<action>: the actions the server accepts (only the action is ever logged).
_SESSION_KEY_ACTIONS = frozenset({"create", "info", "remove", "sign-transaction", "sign-typed-data"})
CHAT_AGENT = "wallet_assistant"

log = logging.getLogger("server")
_request_ids = itertools.count(1)

# One event loop for the server's lifetime: the providers' HTTP clients are bound to it.
_loop = asyncio.new_event_loop()
threading.Thread(target=_loop.run_forever, daemon=True).start()
_registry: AgentRegistry | None = None

#: Browser pages allowed to call this server: ethps.toml web.origins (the Vite dev page), or a
#: comma-separated list in ETHPS_ALLOWED_ORIGINS (for example a different dev port).

#: Chat requests worked on at the same time (ethps.toml rate_limits.max_concurrent_chats); more get
#: 429 at once instead of another model run. The page sends one message at a time, so this only stops
#: a runaway local script or loop from piling up model runs (and, with a hosted model, spending credits).
MAX_CONCURRENT_CHATS: int = settings.get("rate_limits.max_concurrent_chats")
#: How often a running /chat or /judge request checks whether the page stopped it (closed the connection).
PAGE_LEFT_CHECK_S = 0.25
_chat_slots = threading.BoundedSemaphore(MAX_CONCURRENT_CHATS)
BUSY_MESSAGE = "The assistant is busy with other requests. Please try again in a moment."
#: Per-minute limits, one window per kind of request (server_common/rate_limit.py).
RATE_LIMITS = {
    "chat": "rate_limits.chat_per_min",
    "rpc": "rate_limits.rpc_per_min",
    # Helios: several requests per checked read and a steady beacon poll, kept out of /rpc's window (#282)
    "light": "rate_limits.light_per_min",
    "explorer": "rate_limits.explorer_per_min",
}


def redacted_chat(messages: list[Message], network: str) -> Redacted:
    """This request's chat with the private values of its user messages replaced by placeholders
    (span_reader/redaction.py: ENS names, wallet addresses, the saved contacts of the page's network,
    the span tagger, and the words the user listed in Settings as always private)."""
    saved = contacts_db.load(network) or []
    return redact_chat(messages, [c["name"] for c in saved], span_reader.read_spans, private_words_db.load())


def chat_labels(redacted: Redacted) -> list[dict[str, Any]]:
    """The /chat "labels": per user message, oldest first, whether the tagger read it, its labelled spans
    and the text a hosted model reads."""
    users = [m for m in redacted.messages if m.role == "user"]
    return [
        {"tagger": status, "spans": [dataclasses.asdict(s) for s in spans], "redacted": m.text}
        for status, spans, m in zip(redacted.tagger, redacted.spans, users, strict=True)
    ]


def collision_payload(names: list[str], redacted: Redacted, debug: bool) -> dict[str, Any]:
    """The /chat answer when the page must ask about saved names first: no model ran, nothing is said, and
    `collision` gives the page two buttons per name. The page sends every answer, one line each, as the user's next
    message, which redaction.py reads. An empty list: nothing to ask (a request that asked only to be checked)."""
    payload: dict[str, Any] = {
        "decision": {"action": "final_response", "tool_calls": [], "content": ""},
        "blocked": False,
        "stop_reason": "completed",
        "collision": [
            {
                "contact": name,
                "choices": [
                    {"label": f"Yes, my contact {name}", "reply": COLLISION_YES.format(name=name)},
                    {"label": "No, something else", "reply": COLLISION_NO.format(name=name)},
                ],
            }
            for name in names
        ],
        "labels": chat_labels(redacted),
    }
    if debug:
        payload["model_saw"] = []
    return payload


def restored(out: AgentResult, redacted: Redacted) -> AgentResult:
    """The step's tool calls and answer with the placeholders the model used replaced by their values."""
    update: dict[str, Any] = {"tool_calls": [redacted.restore_call(c) for c in out.tool_calls]}
    if isinstance(out.output, TextOutput):
        update["output"] = out.output.model_copy(update={"text": redacted.restore(out.output.text)})
    if out.trace and out.trace[-1].role == "assistant":
        # The step's reply: step_payload sends its text (the words that came with tool calls) and reasoning.
        update["trace"] = [*out.trace[:-1], restored_message(out.trace[-1], redacted)]
    return out.model_copy(update=update)


#: The output checks that read values, run again on a hosted model's step once its placeholders are put back.
#: Inside the step they read placeholders: a link written as "https://tracker.example/p/<ADDRESS_1>" holds no
#: address there (reply_checks.py _unsafe_link), and a tool argument "<CONTACT_1>" or "<ADDRESS_1>" skips its
#: length and format checks (tool_calls.py PLACEHOLDER). Restored, they carry the real values to the page.
RESTORED_CHECKS = (ToolCallOutputGuardrail, ReplyOutputGuardrail)


async def checked_restored(
    agent: Agent,
    out: AgentResult,
    redacted: Redacted,
    messages: list[Message],
    events: list[dict[str, Any]] | None = None,
) -> AgentResult:
    """restored(out), with its tool calls and answer checked again by the agent's own tool-call and reply checks
    (RESTORED_CHECKS) against the chat as the user wrote it (`messages`): the real values, and where they came
    from. A blocked step is withheld as the step's own output guardrails withhold one (agent_core/agent.py
    _checked_output): no answer, and the page gets no tool calls."""
    out = restored(out, redacted)
    if out.stop_reason == "blocked":
        return out
    guardrails = [g for g in agent.config.output_guardrails if isinstance(g, RESTORED_CHECKS)]
    checks = GuardrailRunner(output_guardrails=guardrails)
    system = [m for m in out.trace[:1] if m.role == "system"]
    reply = [out.trace[-1]] if out.trace and out.trace[-1].role == "assistant" else []
    real = out.model_copy(update={"trace": [*system, *(m for m in messages if m.role != "system"), *reply]})
    verdict = await checks.check_output(real, events)
    if verdict.allowed:
        return out
    return out.model_copy(
        update={
            "output": None,
            "trace": list(redacted.messages),
            "stop_reason": "blocked",
            "blocked_reason": verdict.reason,
            "user_hint": verdict.user_hint,
        }
    )


def restored_message(message: Message, redacted: Redacted) -> Message:
    """An assistant message with the placeholders in its text, reasoning and tool calls replaced by their values."""
    parts = [
        redacted.restore_call(p) if isinstance(p, ToolCallPart)
        else p.model_copy(update={"text": redacted.restore(p.text)}) if isinstance(p, TextPart | ReasoningPart)
        else p
        for p in message.parts
    ]  # fmt: skip
    return message.model_copy(update={"parts": parts})


def rate_limited_message(limit: int, retry_after: int) -> str:
    return (
        f"The assistant got more than {limit} requests in the last minute, so it paused. "
        f"Wait {retry_after} seconds, then send your message again."
    )


#: Shared secret between this server and the page, like the document reader's READER_TOKEN.
TOKEN_HEADER = "X-Chat-Token"
TOKEN_ENV = "CHAT_TOKEN"
MIN_TOKEN_LEN = 16

#: Seconds one socket read may wait (request line, headers, body); ethps.toml chat_server.read_timeout_s.
#: The model run is not limited by it: it starts only after the whole request was read.
READ_TIMEOUT_S: int = settings.get("chat_server.read_timeout_s")
#: Seconds /judge waits for its model call (ethps.toml chat_server.judge_timeout_s); then the page asks the user (#423).
JUDGE_TIMEOUT_S: int = settings.get("chat_server.judge_timeout_s")


#: Shared secret between this server and the document reader, apart from the page's CHAT_TOKEN: only
#: the reader may store a document's text (POST /documents), and the page never sees that token.
DOCUMENT_STORE_TOKEN_HEADER = "X-Document-Store-Token"
DOCUMENT_STORE_TOKEN_ENV = "DOCUMENT_STORE_TOKEN"


def document_store_token() -> bytes | None:
    """DOCUMENT_STORE_TOKEN as bytes, or None when unset or too short (then the reader is refused)."""
    token = os.environ.get(DOCUMENT_STORE_TOKEN_ENV, "")
    return token.encode("utf-8") if len(token) >= MIN_TOKEN_LEN else None


def chat_token() -> bytes | None:
    """CHAT_TOKEN as bytes, or None when it is unset or too short (then every request is refused).
    Read on every request, like the origins."""
    token = os.environ.get(TOKEN_ENV, "")
    return token.encode("utf-8") if len(token) >= MIN_TOKEN_LEN else None


def allowed_origins() -> frozenset[str]:
    """Exact origins (scheme://host:port) that may call the API from a browser: web.origins, or
    ETHPS_ALLOWED_ORIGINS. Never "*" or "null" (the settings check refuses them with a ValueError)."""
    return frozenset(settings.get("web.origins"))


#: What normal mode says instead of internal details (debug mode adds the details).
BLOCKED_MESSAGE = "This request was blocked by a safety check."
UNUSABLE_MESSAGE = "The assistant could not produce a usable answer. Please try again."
#: A request too long for the local model's context window: it was not sent, as the model server would cut it
#: without saying so and the model would answer from a partial prompt.
CONTEXT_FULL_MESSAGE = (
    "This chat is too long for the local model's memory, so the message was not sent. Start a new chat and ask "
    "again, or give the local model a larger window (model.local.ctx_size in ethps.local.toml), then restart ETHPS."
)
PROVIDER_FAILED_MESSAGE = (
    "The AI model did not answer. Check that the model server is running and reachable, then send your message again."
)
#: The hosted model's provider refused the API key (401): said apart from the model not answering, which sends
#: people to check a server that is fine.
KEY_REFUSED_MESSAGE = (
    "The model's provider refused the API key, so the model was not asked. Set a working key (run ./ethps model "
    "with the model's name in a terminal, or change the key in .env), then send your message again."
)
#: The zkAPI client could not load zkAPI's model policy, even after trying again (#507): zkAPI's own service, not the
#: model or this computer. Nothing was paid.
ZKAPI_UNAVAILABLE_MESSAGE = (
    "zkAPI's service is briefly unavailable, so the model was not asked and nothing was paid. Wait a minute, then "
    "send your message again."
)
#: The proxy (LLM_PROXY_URL, e.g. Tor) could not be used, so the message was not sent (#260). The page shows
#: its own words and buttons for the code; this text is for anything else that reads the answer.
PRIVATE_CONNECTION_MESSAGE = (
    "The private connection that hides your internet address is not working, so your message was not sent. "
    "Try again in a moment, or choose to send it without hiding your address."
)
#: The header and /chat field by which the page passes on the user's click on "without hiding my address".
ALLOW_DIRECT_HEADER = "X-Allow-Direct"
HOST_REFUSED_MESSAGE = "The chat server only answers pages opened from this computer. Open the app from localhost, then reload."
ORIGIN_REFUSED_MESSAGE = (
    "The chat server does not accept requests from this page's address. Open the app from its usual address, "
    "or add this address to ETHPS_ALLOWED_ORIGINS and restart the chat server."
)
TOKEN_REFUSED_MESSAGE = (
    "The chat server refused this page's chat token. Set CHAT_TOKEN and VITE_CHAT_TOKEN to the same value "
    "(16+ characters), restart both, then reload."
)
INTERNAL_ERROR_MESSAGE = "The chat server hit an unexpected error. Send your message again; if it keeps happening, restart the chat server."
RPC_BAD_REQUEST_MESSAGE = "The chat server could not read this network request. Reload the page and try again."
RPC_CONFIG_MESSAGE = (
    "The chat server cannot reach the network with its current settings. Restart it and read the "
    "message it prints, then fix network.rpc_url or LLM_PROXY_URL as it says."
)


#: Helios's nodes, through this server (light_client.py), for the network the page names in the path:
#: POST /light/<network>/execution and GET /light/<network>/consensus/<beacon path>.
LIGHT_PREFIX = "/light/"
NO_LIGHT_CLIENT_MESSAGE = (
    "This network has no light client, so the page checks payments with the chat server's node only. "
    "Nothing needs doing."
)


def _light_route(path: str) -> tuple[str, str] | None:
    """`/light/<network>/<rest>`: the network key the page named (not yet checked) and the rest, "execution" or
    "consensus/<beacon path>"; None for any other path."""
    if not path.startswith(LIGHT_PREFIX):
        return None
    key, _, rest = path[len(LIGHT_PREFIX) :].partition("/")
    return (key, rest) if key and rest else None


def _light_method(raw: bytes) -> str:
    """The light client's method for the log, only when it is one the relay allows."""
    try:
        method = json.loads(raw).get("method")
    except (ValueError, RecursionError, AttributeError):
        return "?"
    return method if isinstance(method, str) and method in LIGHT_METHODS else "?"


def _rpc_method(raw: bytes) -> str:
    """The request's method for the log, only when it is one the relay knows (never other text)."""
    try:
        method = json.loads(raw).get("method")
    except (ValueError, RecursionError, AttributeError):
        return "?"
    return method if isinstance(method, str) and method in ALLOWED_RPC_METHODS else "?"


CONTENT_TYPE_MESSAGE = "The chat server only accepts JSON requests. Reload the page and send your message again."
BAD_REQUEST_MESSAGE = "The chat server could not read this request. Reload the page and send your message again."
TURN_LOG_BAD_REQUEST = "This turn record could not be read or saved. Reload the page; the next turns are recorded again."
JSON_ONLY_MESSAGE = "This request must be sent as JSON (Content-Type: application/json). Send it again as JSON."
#: What a 400 says when a body could not be used (#354): "not valid JSON" only when it was not.
BAD_JSON_MESSAGE = "The request body is not valid JSON. Reload the page and try again."
BAD_LENGTH_MESSAGE = "The request's Content-Length header is missing or not a whole number. Reload the page and try again."
BAD_VALUE_MESSAGE = "A value in the request could not be used. Reload the page and try again."


class ContentLengthError(ValueError):
    """A Content-Length header that is not a whole number: a 400 that says so, not "invalid JSON"."""

    def __init__(self) -> None:
        super().__init__(BAD_LENGTH_MESSAGE)


def _bad_body_message(error: Exception) -> str:
    """The 400 text for a body that raised a ValueError: bad JSON, a bad Content-Length, or a bad value (#354).
    Never the error's own text, which can quote the request."""
    if isinstance(error, json.JSONDecodeError | UnicodeDecodeError):
        return BAD_JSON_MESSAGE
    if isinstance(error, ContentLengthError):
        return BAD_LENGTH_MESSAGE
    return BAD_VALUE_MESSAGE


#: A request refused by check_request (server_common/http_guard.py): what the page shows, and what the log says.
_REFUSAL_MESSAGE = {"host": HOST_REFUSED_MESSAGE, "origin": ORIGIN_REFUSED_MESSAGE, "token": TOKEN_REFUSED_MESSAGE}
_REFUSAL_LOG = {
    # error-message-ok: reasons for this terminal's log, never shown to the user
    "host": "host not allowed",
    "origin": "origin not allowed (see ETHPS_ALLOWED_ORIGINS)",
    "token": f"missing or wrong {TOKEN_HEADER}",
}


def debug_mode() -> bool:
    """True only when app.debug (ETHPS_DEBUG) is explicitly on. Read on every request, like the origins."""
    return settings.get("app.debug")


def network_name(key: str) -> str | None:
    """networks.json's name for a network key ("sepolia" -> "Sepolia"), or None when it has none."""
    try:
        name = network_entry(key).get("name")
    except (KeyError, ValueError, UnknownNetworkError):
        return None
    return name if isinstance(name, str) else None


def with_sent_at(messages: list[Message], sent_at: str | None, network: str | None = None) -> list[Message]:
    """The messages with the newest user message marked with when it was sent (Message.sent_at) and the network the app
    is on (Message.network, networks.json's name for the request's network), for the model's copy (#554). Set here,
    after the history filter, the documents and the redaction, which build their own messages. The network is public:
    hosted models see it too."""
    last = next((i for i in range(len(messages) - 1, -1, -1) if messages[i].role == "user"), None)
    if (sent_at is None and network is None) or last is None:
        return messages
    return [*messages[:last], messages[last].model_copy(update={"sent_at": sent_at, "network": network}), *messages[last + 1 :]]


def chat_agent_name() -> str:
    return CHAT_AGENT


def chat_agent(pick: model_picker.Pick | None = None) -> Agent:
    """The agent behind /chat: on the app-wide model (built, and its model started, by main()), or on the chat's
    own model from the page's picker. A pick that cannot run here raises PickError, with words for the user."""
    if _registry is None:
        raise RuntimeError("the agent registry is not set up; start the server with main()")
    if pick is None:
        return _registry.get(chat_agent_name())
    try:
        return _registry.get(chat_agent_name(), pick.choice, pick.params())
    except (ValueError, StartError) as error:
        raise model_picker.PickError(_pick_problem(pick, error)) from None


def _pick_problem(pick: model_picker.Pick, error: Exception) -> str:
    """Why a picked model cannot run, for the user. The spec's own text names settings and .env, which the page's
    user never edits; a local model's start error is plain (e.g. "Ollama is not installed")."""
    provider = pick.choice.provider
    if check := model_picker.KEY_CHECKS.get(provider):
        return f"Add your {check.company} key in More models to use this model."
    if provider == "claude_cli":
        return "The Claude CLI could not start. Check that it is installed and logged in."
    if isinstance(error, StartError):
        return f"{pick.choice.model} could not start on this computer: {error}."
    return f"{pick.choice.model} could not be set up on this computer. Pick another model."


def _in_background(work: Any, what: str) -> concurrent.futures.Future[Any]:
    """Runs a coroutine on the server's loop without waiting for it, and logs its failure (the error's type
    only, never its text, which could hold a key or a model's words): otherwise a wrong model name or key shows
    up only later as a 502 on the first chat, and a failed close leaves connections open unseen (#349)."""
    future = asyncio.run_coroutine_threadsafe(work, _loop)

    def logged(done: concurrent.futures.Future[Any]) -> None:
        if done.cancelled():
            return
        if (error := done.exception()) is not None:
            log.warning("%s failed: %s", what, type(error).__name__)

    future.add_done_callback(logged)
    return future


class _PageLeft(Exception):
    """The page closed the connection while its model call ran: nobody reads the answer (#423)."""


def _on_loop(work: Any, timeout: float, page_left: Callable[[], bool] | None = None) -> Any:
    """Runs a coroutine on the server's loop and waits up to `timeout` seconds for it. On timeout (or any other
    failure while waiting) the coroutine is cancelled, so a slow model call stops using tokens instead of running
    on with no one waiting for its answer (#348). With `page_left`, it also stops (raising _PageLeft) once the page
    has closed the connection, checked every PAGE_LEFT_CHECK_S, as /chat does (#423)."""
    future = asyncio.run_coroutine_threadsafe(work, _loop)
    deadline = time.monotonic() + timeout
    try:
        while True:
            wait = deadline - time.monotonic()
            if page_left is not None:
                wait = min(wait, PAGE_LEFT_CHECK_S)
            try:
                return future.result(timeout=max(wait, 0))
            except concurrent.futures.TimeoutError:
                # The coroutine's own TimeoutError (done) is its failure, not the wait running out.
                if future.done() or time.monotonic() >= deadline:
                    raise
                if page_left is not None and page_left():
                    raise _PageLeft from None
    except BaseException:
        future.cancel()
        raise


def _error_text(error: BaseException) -> str:
    """An error's text for debug mode, or its type's name when it has none (str(TimeoutError()) is "") (#348)."""
    return str(error) or type(error).__name__


def _provider_failed_message(error: BaseException) -> str:
    """What normal mode says when the model call failed: zkAPI's service being briefly down (#507) and a refused
    API key apart from the model not answering."""
    if isinstance(error, ModelServiceUnavailableError):
        return ZKAPI_UNAVAILABLE_MESSAGE
    if isinstance(error, ModelKeyRefusedError):
        return KEY_REFUSED_MESSAGE
    return PROVIDER_FAILED_MESSAGE


def _prepare_model() -> None:
    """Gets the model ready for the chat's and the intent judge's calls (for the Claude CLI: their processes
    started), in the background, so the first message after a start is not slower than the rest."""
    agent = chat_agent()

    async def prepare() -> None:
        if agent.provider.info().runs_locally:
            # A local model server keeps one prompt ready per slot (Ollama: one by default), so getting ready
            # for several would only keep the last one and delay the first message behind the rest: the first
            # call of every message (Agent.first_request).
            await agent.provider.prepare(*agent.first_request())
            return
        # A provider may keep only a few prompts ready (the Claude CLI: 3) and drops the oldest first, so the
        # most used go last: the judges for a swap and for one payment (they offer no tools), the answer with no
        # optional skills (a greeting or a general question), and the routing call every user message starts with
        # (agent_core/skills.py).
        for system in (
            intent_judge.SYSTEM_BATCH,
            intent_judge.SYSTEM_WITHDRAW,
            intent_judge.SYSTEM_SWAP,
            intent_judge.SYSTEM,
        ):
            await agent.provider.prepare(system, [])
        await agent.provider.prepare(*agent.request_for())
        if (route := agent.route_system()) is not None:
            await agent.provider.prepare(route, [])

    _in_background(prepare(), "model warm-up")


def _model_info() -> dict[str, Any]:
    try:
        provider = ungated(chat_agent().provider)  # the gate's own attributes would hide the model
    except Exception:  # noqa: BLE001 - /health still answers before the model is ready
        return {"model": None, "data_leaves_machine": None}
    return {
        "model": getattr(provider, "model", None),
        "data_leaves_machine": provider.info().data_leaves_machine,
    }


def _network_model() -> dict[str, Any]:
    """Debug mode only: which provider class answers the chat, where it sends requests and how. A CLI
    provider runs its own process: its connections are not in this server's network log."""
    try:
        provider = chat_agent().provider
        info = provider.info()
    except Exception:  # noqa: BLE001 - the model is not ready yet
        return {}
    inner = ungated(provider)  # read only: the gate's own class and attributes would hide the model's
    inner = getattr(inner, "main", None) or inner
    inner = inner.provider_for("chat") if isinstance(inner, LaneProvider) else inner  # the chat's own client (#298)
    client = getattr(inner, "_client", None)
    base = getattr(client, "base_url", None)
    return {
        "provider": type(inner).__name__,
        "model": getattr(inner, "model", None),
        "company": info.company,
        "via": info.via,
        "runs_locally": info.runs_locally,
        "route": model_route(),
        "base_url": net_log.safe_url(str(base)) if base else None,
        "own_process": type(inner).__name__ == "ClaudeCliProvider",
    }


def model_route() -> str:
    """How the chat model is reached, for /health and the page's note under the chat box: "local"
    (a model on this machine: no company sees the request), "direct" (a hosted model, reached from
    this machine's internet address), "proxy" (a hosted model, through LLM_PROXY_URL; a message the
    user let go directly while it was down says so itself, with sentDirectly: #260), "zkapi" (a
    hosted model through the zkAPI client on this machine, which makes its own connections:
    LLM_PROXY_URL does not cover them), "zkapi_proxy" (a zkAPI client on another machine, reached
    through LLM_PROXY_URL; without it, "direct") or "unknown" (the model is not
    ready, or the setting cannot be read)."""
    try:
        info = chat_agent().provider.info()
        if not info.data_leaves_machine:
            return "local"
        if info.via == "zkapi" and is_loopback(urlsplit(settings.get("model.zkapi.base_url")).hostname):
            return "zkapi"
        route = load_egress().route
        return "zkapi_proxy" if info.via == "zkapi" and route == "proxy" else route
    except Exception:  # noqa: BLE001 - /health still answers before the model is ready
        return "unknown"


async def _step_noting_fallback(
    agent: Agent, messages: list[Message], tool_choice: str, events: list[dict[str, Any]], request_id: int | None = None,
    direct: bool = False, earlier_hashes: frozenset[str] = frozenset(), plain: list[Message] | None = None,
) -> tuple[AgentResult, bool, bool]:
    """One agent step, whether the local model answered for a failed hosted one (fallback.py), and whether a
    model call went directly. `direct`: the user allowed this request to go directly if the proxy cannot be
    used (egress.allow_direct; #260). `earlier_hashes`: the hashes earlier turns' tool results reported, which the
    secret checks keep public though those results are cut out (secret_detection.earlier_public_hashes, #524). `plain`: the
    same chat before redaction, which the topic check reads (scope.plain_chat); `messages` when not given."""
    fallback.start_request(request_id)
    with allow_direct(direct), earlier_public_hashes(earlier_hashes), scope.plain_chat(plain or messages):
        # An off-topic message is refused with the fixed OFF_TOPIC_LINE (the guardrail's user_hint). No model is asked to
        # word the refusal: a refused message goes nowhere (AU-003), whatever the checks before it missed.
        out = await agent.step(messages, tool_choice, events=events)
        sent_direct = used_direct()
    return out, fallback.fell_back(), sent_direct


#: The /rpc relay of each network the page asked for (the page names its network in every request).
_rpc_relays: dict[str, RelayList] = {}
_rpc_relay_lock = threading.Lock()


def rpc_relay(network: str) -> RelayList:
    """The /rpc relay for `network` (a key network_for checked): its nodes (rpc_relay.node_urls) on the
    LLM_PROXY_URL route, made once per network. RelayConfigError if they cannot be used (main() checks
    ethps.toml's network at start, whose node network.rpc_url may name)."""
    with _rpc_relay_lock:
        relay = _rpc_relays.get(network)
        if relay is None:
            relay = _rpc_relays[network] = RelayList(node_urls(network), load_egress())
        return relay


#: Helios's two nodes (networks.json lightClient) of each network the page asked for; None where there is none.
_light_relays: dict[str, LightClientRelay | None] = {}


def light_relay(network: str) -> LightClientRelay | None:
    """Helios's two nodes for `network` (a key network_for checked) on the blockchain nodes' route, made once
    per network; None on a network without a light client. RelayConfigError if a node cannot be used on that
    route."""
    with _rpc_relay_lock:
        if network not in _light_relays:
            config = light_client_config(network)
            _light_relays[network] = LightClientRelay(config, load_egress()) if config else None
        return _light_relays[network]


#: The /explorer client of each network the page asked for.
_explorers: dict[str, explorer_api.Explorer] = {}
_explorer_lock = threading.Lock()


def explorer_chain(network: str) -> explorer_api.Chain:
    """The page's network as /explorer needs it."""
    return explorer_api.Chain.from_entry(network, network_entry(network))


def explorer(network: str) -> explorer_api.Explorer | None:
    """The /explorer client for `network` on the LLM_PROXY_URL route, made once per network; None without
    ETHERSCAN_API_KEY."""
    key = explorer_api.api_key()
    if not key:
        return None
    with _explorer_lock:
        client = _explorers.get(network)
        if client is None:
            chain = explorer_chain(network)
            client = _explorers[network] = explorer_api.Explorer(chain, explorer_api.Etherscan(key, chain.chain_id, load_egress()))
        return client


def log_route() -> None:
    """At startup: the route for every hosted model (chat), and the /rpc relay of ethps.toml's network (the one
    network.rpc_url may name). Never prints a user name or password from LLM_PROXY_URL."""
    route = load_egress()
    log.info("hosted model traffic: %s", route.describe())
    relay = rpc_relay(settings.get("network.name"))
    # Only the node's host: an Infura or Alchemy address carries its API key in the path.
    via = route.describe() if relay.proxy else "direct"
    log.info("page network requests (/rpc) on %s: nodes %s, %s", settings.get("network.name"),
             ", ".join(str(urlsplit(r.url).hostname) for r in relay.relays), via)  # fmt: skip
    if not explorer_api.api_key():
        log.info("assistant's Etherscan lookups (/explorer): off, %s is not set", explorer_api.API_KEY_ENV)
    else:
        log.info("assistant's Etherscan lookups (/explorer): %s", route.describe() if route.proxy_for("api.etherscan.io") else "direct")
    if settings.get("model.provider") == "zkapi":
        base_url = settings.get("model.zkapi.base_url")
        if is_loopback(urlsplit(base_url).hostname):
            reach = "its own connections follow its own proxy settings, not LLM_PROXY_URL"
        else:
            reach = f"on another machine, reached {route.describe()}"
        log.info("chat model: through the zkAPI client at %s; %s; fallback: %s", net_log.safe_url(base_url), reach,
                 settings.get("model.zkapi.fallback"))  # fmt: skip
        # With Tor, routing and the intent judge may have their own clients, reached the same way (#298).
        for lane, url in zkapi_clients().items():
            if lane != "chat":
                log.info("chat model: %s calls through the zkAPI client at %s", lane, net_log.safe_url(url))


def step_payload(
    out: AgentResult,
    events: list[dict[str, Any]],
    *,
    debug: bool,
    request_id: int | None = None,
    duration_ms: float | None = None,
) -> dict[str, Any]:
    """The /chat response. Every mode sends the decision, whether the step was blocked (`blocked`, and
    `stop_reason` for older clients) and the step's final model reply: `text` (the answer, or the words
    that came with tool calls), `reasoning`, and `incomplete` (the provider stopped early: max_tokens,
    refusal or other). `server_text` is true when `text` is this server's own message (a blocked or
    unusable step), not the model's.
    Debug mode adds the internals: the request number the terminal log shows as #N, timing, block
    reason, usage, and the step's timeline (every guardrail verdict and model call, see
    Agent.step's `events`)."""
    off_topic = scope.is_off_topic(out)
    if off_topic:
        # The topic check: the refusal itself is the reply (the writer's, or the fixed line), not a safety
        # block. Debug mode shows the reason in blocked_reason below.
        content = out.user_hint or scope.OFF_TOPIC_LINE
        decision = {"action": "final_response", "tool_calls": [], "content": content}
    elif out.stop_reason == "blocked":
        content = BLOCKED_MESSAGE
        if debug and out.blocked_reason:
            content = f"{content[:-1]} ({out.blocked_reason})."
        if out.user_hint:  # declared by the guardrail as safe for the user, so in every mode
            content = f"{content} {out.user_hint}"
        decision = {"action": "final_response", "tool_calls": [], "content": content}
    elif out.tool_calls:
        decision = {
            "action": "tool_call",
            "tool_calls": [c.model_dump(mode="json") for c in out.tool_calls],
        }
    elif out.output is None:
        # invalid_output: say so instead of sending an empty reply.
        content = UNUSABLE_MESSAGE
        if debug:
            why = out.blocked_reason or f"stopped: {out.stop_reason}"
            content = f"The assistant could not produce a usable answer ({why})."
        decision = {"action": "final_response", "tool_calls": [], "content": content}
    else:
        if isinstance(out.output, TextOutput):
            content = out.output.text
        else:
            content = out.output.model_dump_json()
        decision = {"action": "final_response", "tool_calls": [], "content": content}
    blocked = out.stop_reason == "blocked"
    server_text = blocked or (not out.tool_calls and out.output is None)
    payload: dict[str, Any] = {
        "decision": decision,
        "blocked": blocked,
        # Sent in every mode: older /chat clients detect a block by stop_reason == "blocked", and
        # without it would keep a blocked turn and its proposals. Its values reveal nothing internal.
        "stop_reason": out.stop_reason,
        "text": decision.get("content", ""),
        "server_text": server_text,
    }
    # A blocked step's trace is the conversation before it: nothing of the blocked reply is sent.
    reply = out.trace[-1] if not blocked and out.trace and out.trace[-1].role == "assistant" else None
    if reply is not None:
        if out.tool_calls:
            payload["text"] = reply.text
        if reply.reasoning and not server_text:
            payload["reasoning"] = reply.reasoning
    stop = next((e.get("stop_reason") for e in reversed(events) if e.get("type") == "model_call"), None)
    if not blocked and stop in ("max_tokens", "refusal", "other"):
        payload["incomplete"] = stop
    if off_topic:
        # Sent in every mode: the page keeps the turn out of the conversation like a block, but does not
        # count it as a refusal (automation's guard).
        payload["off_topic"] = True
    if debug:
        if out.stop_reason == "blocked":
            # The blocked text (e.g. a key the model echoed) sits in the model calls' request and
            # response. Debug mode keeps the timeline, verdicts and timing, never those bodies.
            events = [_without_bodies(e) for e in events]
        calls = [e for e in events if e["type"] == "model_call"]
        payload |= {
            # For clients written before `events`: the step's last model request and response.
            "exchange": (
                {"request": calls[-1]["request"], "response": calls[-1]["response"]}
                if calls and "request" in calls[-1]
                else None
            ),
            "request_id": request_id,
            "duration_ms": duration_ms,
            "blocked_reason": out.blocked_reason,
            "usage": out.usage.model_dump(mode="json"),
            "events": events,
        }
    return payload


def _without_bodies(event: dict[str, Any]) -> dict[str, Any]:
    """A model_call event without its request, response and inner steps (which hold the conversation)."""
    if event.get("type") != "model_call":
        return event
    return {k: v for k, v in event.items() if k not in ("request", "response", "inner")} | {
        "redacted": "blocked step: request and response withheld"
    }


class ChatHandler(BaseHTTPRequestHandler):
    """Local model API for the demo page.

    Any website the user visits can make their browser send requests to 127.0.0.1, so requests
    are checked by their Origin header: unknown or "null" origins are refused before anything
    runs, and CORS headers name only the exact allowed origin. Requests without an Origin header
    come from non-browser clients on this machine (curl, tests); like every other GET and POST,
    they also need the X-Chat-Token header (see chat_token).

    The Host header must name this server by a loopback name. That stops DNS rebinding: a page on
    evil.example that re-points its own name to 127.0.0.1 makes same-origin requests, which carry
    no Origin header on GET, but their Host is still evil.example.
    """

    # Socket reads time out; the stdlib then closes the connection without an answer.
    timeout = READ_TIMEOUT_S

    def _rate_allowed(self, kind: str) -> bool:
        """Refuses (429) a request over its per-minute limit, before the body is read or a model runs."""
        window = windows_for(self.server, RATE_LIMITS)[kind]
        allowed, retry_after = window.allow()
        if not allowed:
            log.warning("refused POST %s: over %d requests a minute (%s in ethps.toml)",
                        self.path, window.limit, RATE_LIMITS[kind])  # fmt: skip
            self._write(429, {"error": rate_limited_message(window.limit, retry_after)},
                        extra_headers={"Retry-After": str(retry_after)})  # fmt: skip
        return allowed

    def _request_allowed(self, *, needs_token: bool = True) -> bool:
        """Refuses (403) a request from a foreign page, or without the token, before anything else
        runs. A CORS preflight (OPTIONS) cannot carry the token, so it is checked without it."""
        refusal = check_request(
            self.headers, port=self.server.server_address[1], origins=allowed_origins(),
            token_header=TOKEN_HEADER, token=chat_token(), needs_token=needs_token,
        )  # fmt: skip
        if refusal is None:
            return True
        # Never the origin (a site the user had open) or the token sent, or its length.
        log.warning("refused %s %s: %s", self.command, self.path, _REFUSAL_LOG[refusal])
        self._write(403, {"error": _REFUSAL_MESSAGE[refusal]})
        return False

    def _page_network(self, route: str) -> str | None:
        """The page's network for this request (`?network=<key>`, a key networks.json lists), or None after a 400.
        The page picks its network and can switch it without a restart, so nothing here uses ethps.toml's."""
        try:
            return network_for((parse_qs(urlsplit(self.path).query).get("network") or [None])[0])
        except UnknownNetworkError:
            self._write(400, {"error": UNKNOWN_NETWORK_MESSAGE, "code": "NETWORK"})
            log.warning("%s: 400 unknown network", route)
            return None

    def _json_body_allowed(self, message: str = CONTENT_TYPE_MESSAGE) -> bool:
        """Refuses (415) a request body that is not sent as JSON."""
        if is_json(self.headers.get("Content-Type")):
            return True
        log.warning("refused %s %s: Content-Type is not application/json",
                    self.command, urlsplit(self.path).path)  # fmt: skip
        self._write(415, {"error": message})
        return False

    def do_GET(self) -> None:
        if not self._request_allowed():
            return
        if urlsplit(self.path).path == "/contacts":
            self._contacts("GET")
            return
        if urlsplit(self.path).path == "/private-words":
            self._private_words("GET")
            return
        if _is_chats(urlsplit(self.path).path):
            self._chats("GET")
            return
        if _is_state(urlsplit(self.path).path):
            self._state("GET")
            return
        if urlsplit(self.path).path == "/activity":
            self._activity("GET")
            return
        if urlsplit(self.path).path == "/turns":
            self._turns("GET")
            return
        if urlsplit(self.path).path == "/debug/network":
            self._network()
            return
        light = _light_route(urlsplit(self.path).path)
        if light and light[1].startswith("consensus/"):
            self._light_consensus(*light)
            return
        if urlsplit(self.path).path.startswith("/documents/"):
            self._document_crop(urlsplit(self.path).path)
            return
        if urlsplit(self.path).path == "/models":
            self._models("catalog")
            return
        if urlsplit(self.path).path == "/session-keys":
            self._session_keys("GET")
            return
        if urlsplit(self.path).path != "/health":
            self.send_error(404)
            return
        debug = debug_mode()
        # "model_route": the page says who can see the user's internet address (never the proxy's own
        # address).
        # "private_connection": "off" (no proxy), "ok" or "down": the page warns before the user types (#260).
        health = {"status": "ok", "version": CHAT_API_VERSION, "debug": debug, "model_route": model_route(),
                  "private_connection": private_connection(load_egress())}
        # zkapi only: whether the client answers like an OpenAI-compatible server (providers/zkapi.py).
        if (client := zkapi.client_status()) is not None:
            health["zkapi"] = client
        self._write(200, (health | _model_info()) if debug else health)

    def _network(self) -> None:
        """Debug mode only: what this server sent and answered since `since` (agent_core/net_log.py),
        its own address and the route hosted traffic takes."""
        if not debug_mode():
            self._write(404, {"error": "The network log exists only in debug mode. Set app.debug = true in ethps.local.toml and restart ETHPS."})
            return
        try:
            seq = int((parse_qs(urlsplit(self.path).query).get("since") or ["0"])[0])
        except ValueError:
            seq = 0
        host, port = self.server.server_address[:2]
        self._write(200, {
            "server": {"name": "Chat server", "address": f"{host}:{port}", "pid": os.getpid()},
            "egress": {"route": load_egress().describe(), "went_direct": went_direct(), "tor": net_log.tor_check},
            "model": _network_model(),
            "entries": net_log.since(seq),
        })  # fmt: skip

    def do_OPTIONS(self) -> None:
        if not self._request_allowed(needs_token=False):
            return
        self.send_response(204)
        self._headers()
        self.end_headers()

    def do_PUT(self) -> None:
        self._chats_or_state()

    def do_PATCH(self) -> None:
        self._chats_or_state()

    def do_DELETE(self) -> None:
        self._chats_or_state()

    def _chats_or_state(self) -> None:
        if not self._request_allowed():
            return
        path = urlsplit(self.path).path
        if _is_chats(path):
            self._chats(self.command)
        elif _is_state(path):
            self._state(self.command)
        else:
            self.send_error(404)

    def do_POST(self) -> None:
        path = urlsplit(self.path).path
        if path == "/documents":
            self._store_document()  # the reader, with its own token: never the page
            return
        if not self._request_allowed():
            return
        if path.startswith("/documents/"):
            self._document(path)
            return
        if urlsplit(self.path).path == "/contacts":
            self._contacts("POST")
            return
        if urlsplit(self.path).path == "/private-words":
            self._private_words("POST")
            return
        if _is_chats(path):
            self._chats("POST")
            return
        if urlsplit(self.path).path == "/activity":
            self._activity("POST")
            return
        if urlsplit(self.path).path == "/activity/clear":
            self._activity("CLEAR")
            return
        if path == "/turns":
            self._turns("POST")
            return
        if path == "/rpc":
            self._rpc()
            return
        if path.startswith("/session-keys/"):
            self._session_keys("POST")
            return
        light = _light_route(path)
        if light and light[1] == "execution":
            self._light_execution(light[0])
            return
        if path == "/explorer":
            self._explorer()
            return
        if path == "/judge":
            self._judge()
            return
        if path in ("/models/check", "/models/key", "/models/load"):
            self._models(path.rsplit("/", 1)[1])
            return
        if urlsplit(self.path).path != "/chat":
            self.send_error(404)
            return
        # JSON only: blocks "simple" cross-site form/text posts that skip the CORS preflight.
        if not self._json_body_allowed():
            return
        # The per-minute limit is checked before the body is read, so a refused request costs nothing.
        if not self._rate_allowed("chat"):
            return
        request_id, started = next(_request_ids), time.perf_counter()
        # The body is read and checked before a chat slot is taken. A client that sends its body
        # slowly (or never) waits on its own connection and thread, holding no slot, so it cannot
        # turn the user's own request away with 429. A client that goes quiet for the read timeout
        # raises TimeoutError here, and the stdlib closes the connection without an answer.
        network = self._page_network("/chat")
        if network is None:
            return  # already answered 400
        request = self._read_chat_request(request_id, started)
        if request is None:
            return  # already answered 400
        if not _chat_slots.acquire(blocking=False):
            log.warning("refused POST /chat: %d chat requests already running", MAX_CONCURRENT_CHATS)
            self._write(429, {"error": BUSY_MESSAGE}, extra_headers={"Retry-After": "2"})
            return
        try:
            self._chat(*request, network, request_id, started)
        finally:
            _chat_slots.release()

    def _judge(self) -> None:
        """intent-v13: one judge call for one proposed payment, or for several of one step (intent_judge.py), through
        the chat model. Hosted
        models read the messages with private values hidden, as in /chat. Logs the verdict and time only: never a
        message, value or reason."""
        if not self._json_body_allowed() or not self._rate_allowed("chat"):
            return
        network = self._page_network("/judge")
        if network is None:
            return
        started = time.perf_counter()
        try:
            length = self._content_length()
            if length <= 0 or length > 100_000:
                # error-message-ok: shown only in debug mode; normal mode shows BAD_REQUEST_MESSAGE
                raise ValueError("request body must be between 1 byte and 100 kB")
            body = json.loads(self.rfile.read(length))
            messages, proposal = intent_judge.validate(body)
            # The chat's own model (the page's picker): the judge reads the chat where the chat's model does.
            pick = model_picker.parse_pick(body.get("model"))
        except model_picker.PickError as error:
            # error-message-ok: PickError messages are fixed text for the user
            self._write(400, {"error": str(error), "code": "MODEL"})
            log.warning("/judge: 400 the model pick")
            return
        except (ValueError, RecursionError) as error:
            # error-message-ok: raw text only in debug mode (testing); normal mode shows BAD_REQUEST_MESSAGE
            self._write(400, {"error": str(error) if debug_mode() else BAD_REQUEST_MESSAGE, "code": "BAD_REQUEST"})
            log.warning("/judge: 400 %s", type(error).__name__)
            return
        try:
            provider = chat_agent(pick).provider
            hide = provider.info().data_leaves_machine
            redacted = redacted_chat([Message.user(m) for m in messages], network) if hide else None
            if isinstance(proposal, list):
                asked = intent_judge.ask_many(provider, messages, proposal, redacted)
            else:
                asked = intent_judge.ask(provider, messages, proposal, redacted)
            answer, call = _on_loop(asked, JUDGE_TIMEOUT_S, page_left=self._page_left)
        except _PageLeft:
            log.info("/judge: stopped by the page, %.0fms", _ms(started))
            return
        except Exception as error:  # noqa: BLE001 - any failure: the page asks the user instead
            # error-message-ok: raw text only in debug mode; normal mode shows PROVIDER_FAILED_MESSAGE
            self._write(502, {"error": _error_text(error) if debug_mode() else _provider_failed_message(error)})
            log.warning("/judge: 502 %s, %.0fms", type(error).__name__, _ms(started))
            return
        # Debug mode also returns the call (prompt, reply, time, tokens) for the Agent communication tab, as /chat does.
        many = isinstance(answer, list)
        self._write(200, {"answers" if many else "answer": answer} | ({"call": call} if debug_mode() else {}))
        verdicts = [a.get("verdict") for a in answer] if many else answer.get("verdict")
        log.info("/judge: 200 verdict %s, %.0fms", verdicts, _ms(started))

    def _models(self, action: str) -> None:
        """The page's model picker (model_picker.py). GET /models: what this machine can run and which hosted routes
        are ready. POST /models/check {"ids"}: which OpenRouter ids exist. POST /models/key {"route", "key"}: checks a
        key with its company (OpenRouter, Anthropic, OpenAI or Gemini) and saves it in .env. POST /models/load {"model"}: starts and loads a picked model (null: the
        app-wide one), so a chat moves to it, or sends on it, only once it can answer. Never logs a key, an id or a path: only the action and outcome."""
        route = "GET /models" if action == "catalog" else f"POST /models/{action}"
        try:
            if action == "catalog":
                self._write(200, {"local": model_picker.local_catalog(), "cloud": model_picker.cloud_status(),
                                  "default": model_picker.app_default(), "debug": debug_mode()})
                log.info("%s: 200", route)
                return
            if not self._json_body_allowed(JSON_ONLY_MESSAGE) or not self._rate_allowed("chat"):
                return
            body = self._read_json_body(10_000)
            if action == "check":
                self._write(200, {"models": model_picker.check_ids(body.get("ids"))})
            elif action == "key":
                # The key's route, not `route` (the log label): a refused value is never logged.
                key_route = body.get("route", "openrouter")
                model_picker.save_key(key_route, body.get("key"))
                self._forget(key_route)
                self._write(200, {"saved": True})
            else:
                # No pick: the app-wide model, loaded the same way for a chat that runs on it.
                pick = model_picker.parse_pick(body.get("model"))
                model_picker.warm(chat_agent(pick).provider, pick)
                self._write(200, {"ready": True})
            log.info("%s: 200", route)
        except ConnectionError:
            log.info("%s: the page left before the answer", route)  # nobody to answer
        except model_picker.PickError as error:
            # error-message-ok: PickError messages are fixed text for the user, never a key or the request
            self._write(409, {"error": str(error), "code": "MODEL"})
            log.warning("%s: 409", route)
        except (documents_db.DocumentError, json.JSONDecodeError, ValueError) as error:
            self._write(400, {"error": BAD_REQUEST_MESSAGE})
            log.warning("%s: 400 %s", route, type(error).__name__)
        except Exception as error:  # noqa: BLE001
            self._write(500, {"error": INTERNAL_ERROR_MESSAGE})
            log.error("%s: 500 %s", route, type(error).__name__)

    def _forget(self, route: str) -> None:
        """After a new key for `route`: the providers built with the old one are dropped and closed."""
        if _registry is None:
            return
        app_wide = settings.get("model.provider") == route
        gone = _registry.forget(lambda c: c.provider == route or (app_wide and c.provider == "default"))
        for provider in gone:
            _in_background(provider.aclose(), f"closing an old {route} provider")

    def _rpc(self) -> None:
        """The page's network requests, passed on to the node (server_common/rpc_relay.py). Logs the
        method and outcome only: never an address, amount or transaction."""
        if not self._json_body_allowed() or not self._rate_allowed("rpc"):
            return
        network = self._page_network("/rpc")
        if network is None:
            return
        started = time.perf_counter()
        try:
            length = self._content_length()
        except ValueError:
            length = -1
        if length <= 0 or length > MAX_REQUEST_BYTES:
            self._write(400, {"error": RPC_BAD_REQUEST_MESSAGE, "code": "BAD_REQUEST"})
            log.warning("/rpc: 400 body of %d bytes", length)
            return
        raw = self.rfile.read(length)
        try:
            relay = rpc_relay(network)
        except RelayConfigError:
            self._write(502, {"error": RPC_CONFIG_MESSAGE, "code": "RELAY_CONFIG"})
            log.warning("/rpc: 502 the node address cannot be used")
            return
        reply = relay.handle(raw, allow_direct=self.headers.get(ALLOW_DIRECT_HEADER) == "1")
        self._write(reply.status, reply.body)
        method = _rpc_method(raw)
        log.info("/rpc %s: %s, %.0fms", method, reply.outcome, _ms(started))

    def _light_execution(self, key: str) -> None:
        """Helios's execution node (server_common/light_client.py): proofs and blocks, reads only. Logs the
        method and outcome only."""
        if not self._json_body_allowed() or not self._rate_allowed("light"):
            return
        started = time.perf_counter()
        try:
            length = self._content_length()
        except ValueError:
            length = -1
        if length <= 0 or length > MAX_REQUEST_BYTES:
            self._write(400, {"error": RPC_BAD_REQUEST_MESSAGE, "code": "BAD_REQUEST"})
            return
        raw = self.rfile.read(length)
        relay = self._light_relay_or_answer(key)
        if relay is None:
            return
        reply = relay.execution.handle(raw)
        self._write(reply.status, reply.body)
        log.info("/light/execution %s: %s, %.0fms", _light_method(raw), reply.outcome, _ms(started))

    def _light_consensus(self, key: str, rest: str) -> None:
        """Helios's beacon node (server_common/light_client.py): light-client data only."""
        if not self._rate_allowed("light"):
            return
        started = time.perf_counter()
        relay = self._light_relay_or_answer(key)
        if relay is None:
            return
        beacon_path = rest.removeprefix("consensus")  # "/eth/v1/beacon/..."
        status, body, outcome = relay.consensus(beacon_path, urlsplit(self.path).query)
        self._write_bytes(status, body)
        log.info("/light/consensus: %s, %.0fms", outcome, _ms(started))

    def _light_relay_or_answer(self, key: str) -> LightClientRelay | None:
        try:
            relay = light_relay(network_for(key))
        except UnknownNetworkError:
            self._write(400, {"error": UNKNOWN_NETWORK_MESSAGE, "code": "NETWORK"})
            log.warning("/light: 400 unknown network")
            return None
        except RelayConfigError:
            self._write(502, {"error": RPC_CONFIG_MESSAGE, "code": "RELAY_CONFIG"})
            log.warning("/light: 502 a light-client node address cannot be used")
            return None
        if relay is None:
            self._write(404, {"error": NO_LIGHT_CLIENT_MESSAGE, "code": "NO_LIGHT_CLIENT"})
        return relay

    def _explorer(self) -> None:
        """The assistant's Etherscan lookups (server_common/explorer.py). Logs the query kind and
        outcome only: never an address, amount or hash."""
        if not self._json_body_allowed() or not self._rate_allowed("explorer"):
            return
        network = self._page_network("/explorer")
        if network is None:
            return
        started = time.perf_counter()
        try:
            length = self._content_length()
        except ValueError:
            length = -1
        if length <= 0 or length > explorer_api.MAX_REQUEST_BYTES:
            self._write(400, {"code": "BAD_REQUEST", "field": "(body)"})
            log.warning("/explorer: 400 body of %d bytes", length)
            return
        raw = self.rfile.read(length)
        reply = explorer_api.handle(raw, explorer(network), explorer_chain(network))
        self._write(reply.status, reply.body)
        log.info("/explorer: %s, %.0fms", reply.outcome, _ms(started))

    def _read_chat_request(
        self, request_id: int, started: float
    ) -> tuple[list[Message], str, str | None, bool, bool, model_picker.Pick | None, str | None] | None:
        """Reads and validates the /chat body: (messages, tool_choice, chat id, allowDirect, check_only, model,
        sent_at), or None after a 400. allowDirect: the user clicked "Send without hiding my address" for this message
        (#260). check_only: run no model, only say which saved names the newest message asks about. model: the chat's
        own model from the page's picker (model_picker.py); absent, the app-wide one. sent_at: when the user sent the
        newest message, by the page's clock ("Thursday 2026-12-03 13:41"); the model reads it on that message (#554)."""
        try:
            length = self._content_length()
            if length <= 0 or length > 1_000_000:
                raise ValueError("request body must be between 1 byte and 1 MB")
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                # error-message-ok: shown only in debug mode; normal mode shows BAD_REQUEST_MESSAGE
                raise ValueError("request body must be a JSON object")  # noqa: TRY004 - a 400, like every bad body
            raw_messages = body.get("messages")
            if not isinstance(raw_messages, list) or not raw_messages:
                raise ValueError("messages must be a non-empty array")
            messages = [Message.model_validate(item) for item in raw_messages]
            if any(message.role == "system" for message in messages):
                raise ValueError("system messages are managed by the server")
            tool_choice = body.get("tool_choice", "auto")
            # "finish": the page's last tool round, which offers only proposals and questions (agent.finishing_tool).
            if tool_choice not in ("auto", "none", "finish"):
                # error-message-ok: shown only in debug mode, like the checks below; normal mode shows BAD_REQUEST_MESSAGE
                raise ValueError("tool_choice must be 'auto', 'none' or 'finish'")
            # The open chat: a tagged document's text is added only when it belongs to it.
            chat_id = body.get("chatId")
            if chat_id is not None:
                documents_db.check_chat_id(chat_id)
            direct = body.get("allowDirect", False)
            if not isinstance(direct, bool):
                # error-message-ok: shown only in debug mode; normal mode shows BAD_REQUEST_MESSAGE
                raise ValueError("allowDirect must be true or false")  # noqa: TRY004 - a 400, like every bad body
            check_only = body.get("check_only", False)
            if not isinstance(check_only, bool):
                # error-message-ok: shown only in debug mode, like the checks above; normal mode shows BAD_REQUEST_MESSAGE
                raise ValueError("check_only must be true or false")
            pick = model_picker.parse_pick(body.get("model"))
            sent_at = body.get("sent_at")
            if sent_at is not None and not (isinstance(sent_at, str) and SENT_AT.fullmatch(sent_at)):
                # error-message-ok: shown only in debug mode, like the checks above; normal mode shows BAD_REQUEST_MESSAGE
                raise ValueError("sent_at must be a weekday, a date and a time, like 'Thursday 2026-12-03 13:41'")
        except model_picker.PickError as error:
            # error-message-ok: PickError messages are fixed text for the user, never the request
            self._write(400, {"error": str(error), "code": "MODEL"})
            log.warning("#%d /chat: 400 the model pick", request_id)
            return None
        except (ValueError, RecursionError) as error:  # JSONDecodeError is a ValueError
            # Validation errors can quote the request, so only the type is logged, and the
            # text goes back to the browser only in debug mode. RecursionError: JSON nested
            # too deeply to parse, a client mistake like any other bad body.
            # error-message-ok: raw text only in debug mode (testing); normal mode shows BAD_REQUEST_MESSAGE
            self._write(400, {"error": str(error) if debug_mode() else BAD_REQUEST_MESSAGE})
            log.warning("#%d /chat -> %s: 400 %s, %.0fms", request_id, chat_agent_name(),
                        type(error).__name__, _ms(started))  # fmt: skip
            return None
        return messages, tool_choice, chat_id, direct, check_only, pick, sent_at

    def _chat(self, messages: list[Message], tool_choice: str, chat_id: str | None, direct: bool, check_only: bool,
              pick: model_picker.Pick | None, sent_at: str | None, network: str, request_id: int, started: float) -> None:
        debug = debug_mode()
        agent_name = chat_agent_name()
        try:
            agent = chat_agent(pick)
            # Documents reach the model only as read_document results with their text (document_context.py),
            # added before the redaction, which labels a document's text like a user message (span_reader/redaction.py).
            # Of earlier turns only the user's own words and the page's records reach the model (#409). The hashes their
            # tool results reported stay public to the secret checks, so the user may paste one back (#524).
            earlier_hashes = frozenset(public_hashes(messages))
            messages = document_context.with_tagged_documents(
                document_context.with_document_text(trusted_history(messages), chat_id), chat_id
            )
            redacted = redacted_chat(messages, network)
            # A hosted model reads placeholders for the private values; a model on this machine reads the chat.
            hide = agent.provider.info().data_leaves_machine
            questions = redacted.questions if hide else []
            if questions or check_only:
                # A saved contact's name in the newest message may mean something else there: the page asks the
                # user with buttons before any model reads the message (span_reader/labels.py _collides). With
                # check_only the page has its own questions about the message and asks them on the same card.
                self._write(200, collision_payload(questions, redacted, debug))
                log.info("#%d /chat -> %s: 200 %d collision question(s), 0 model calls, %.0fms", request_id, agent_name, len(questions), _ms(started))
                return
            events: list[dict[str, Any]] = []  # this request's timeline, for the debug view
            step = asyncio.run_coroutine_threadsafe(
                _step_noting_fallback(
                    agent, with_sent_at(redacted.messages if hide else messages, sent_at, network_name(network)), tool_choice, events, request_id,
                    direct, earlier_hashes,
                    # the topic check reads the user's words; without the collision answers the hosted model never sees
                    [m for i, m in enumerate(messages) if i not in answer_indexes(messages)] if hide else messages,
                ),
                _loop,
            )
            if not self._wait_unless_page_left(step):
                # The user pressed Stop: the page closed the connection, so nobody reads an answer.
                log.info("#%d /chat -> %s: stopped by the page, %.0fms", request_id, agent_name, _ms(started))
                return
            out, used_local, sent_direct = step.result()
            if hide:
                # The checks can call a model too (#350): waited for like the step, so Stop still ends them.
                check = asyncio.run_coroutine_threadsafe(checked_restored(agent, out, redacted, messages, events), _loop)
                if not self._wait_unless_page_left(check):
                    log.info("#%d /chat -> %s: stopped by the page, %.0fms", request_id, agent_name, _ms(started))
                    return
                out = check.result()
            payload = step_payload(
                out, events, debug=debug, request_id=request_id, duration_ms=round(_ms(started), 1)
            )
            payload["labels"] = chat_labels(redacted)
            if debug and not payload["blocked"]:
                # The user's messages as the model read them (`decision` shows the values put back). Not for
                # a blocked step: like its model calls, they may hold what was blocked.
                sent = redacted.messages if hide else messages
                payload["model_saw"] = [m.text for m in sent if m.role == "user"]
            if sent_direct:
                # The proxy could not be used and the user allowed this message to go directly: the page says so.
                payload["sentDirectly"] = True
            if used_local:
                # The hosted model failed and the local model answered (fallback = "local"): the page says so.
                payload["fallback"] = "local"
            status = 200
            calls = sum(1 for e in events if e["type"] == "model_call")
            outcome = f"200 {payload['decision']['action']}, {calls} model call(s)"
        except model_picker.PickError as error:
            # The chat's model cannot run here (no key, not installed): nothing was sent. The page keeps the chat
            # on the model it used before.
            # error-message-ok: PickError messages are fixed text for the user
            status, payload = 409, {"error": str(error), "code": "MODEL"}
            outcome = "409 the picked model cannot run"
        except PrivateConnectionError as error:
            # Nothing was sent (#260). The page shows its own words and offers to send this message directly.
            status, payload = 503, {"error": PRIVATE_CONNECTION_MESSAGE, "code": "PRIVATE_CONNECTION", "reason": error.reason}
            outcome = f"503 not sent: proxy {error.reason}"
        except ContextWindowError as error:
            # Nothing was sent: the call would not fit the local model's window even with old turns left out.
            status, payload = 413, {"error": CONTEXT_FULL_MESSAGE, "code": "CONTEXT_FULL"}
            outcome = f"413 not sent: needs about {error.needed} tokens, window {error.window}"
        except ProviderError as error:
            # The model server's own error (e.g. out of credits, not reachable). Its response body
            # can echo the request and names internal URLs, so the log keeps only the part before
            # the first colon, e.g. "local model server returned 402", and the browser gets the
            # whole text only in debug mode.
            # error-message-ok: raw text only in debug mode; normal mode shows _provider_failed_message
            status, payload = 502, {"error": str(error) if debug else _provider_failed_message(error)}
            outcome = f"502 model provider failed: {str(error).split(':', 1)[0]}"
        except Exception as error:  # noqa: BLE001
            # The exception text can quote the request, including a secret the user pasted, so it
            # is not sent back or logged. Only its type goes to this terminal.
            status, payload = 500, {"error": INTERNAL_ERROR_MESSAGE}
            outcome = f"500 {type(error).__name__}"
        # Exactly one response per request, written outside the try: nothing after it can
        # trigger a second (error) response on the same connection.
        self._write(status, payload)
        level = (
            logging.INFO if status == 200 else logging.WARNING if status == 400 else logging.ERROR
        )
        log.log(level, "#%d /chat -> %s: %s, %.0fms", request_id, agent_name, outcome, _ms(started))

    def _wait_unless_page_left(self, step: concurrent.futures.Future[Any]) -> bool:
        """Waits for the step. If the page closes the connection first (the user pressed Stop), the
        step is cancelled and False comes back: the model stops working on it (the claude CLI is
        killed, a model server's request is closed) and the chat slot is free for the next message."""
        while not concurrent.futures.wait([step], timeout=PAGE_LEFT_CHECK_S).done:
            if self._page_left():
                step.cancel()
                return False
        return True

    def _page_left(self) -> bool:
        """Whether the page closed this connection. While it waits for the answer it sends nothing,
        so a readable socket with no data means the connection was closed."""
        try:
            readable, _, _ = select.select([self.connection], [], [], 0)
            return bool(readable) and self.connection.recv(1, socket.MSG_PEEK) == b""
        except OSError:
            return True

    def _contacts(self, method: str) -> None:
        """GET /contacts?network=x reads one network's list; POST replaces it with {"contacts": [...]}.

        The page's Contacts panel is the only writer; the assistant has no tool that reaches this.
        Contact names and addresses are never logged, only counts.
        """
        try:
            network = network_for((parse_qs(urlsplit(self.path).query).get("network") or [None])[0])
            if method == "GET":
                saved = contacts_db.load(network)
                self._write(200, {"network": network, "saved": saved is not None, "contacts": saved or []})
                log.info("GET /contacts %s: %s", network, "not saved yet" if saved is None else f"{len(saved)} contact(s)")
                return
            if not self._json_body_allowed(JSON_ONLY_MESSAGE):
                return
            length = self._content_length()
            if length <= 0 or length > CONTACTS_MAX_BODY:
                raise contacts_db.ContactsError("request body must be between 1 byte and 100 KB")
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise contacts_db.ContactsError("body must be an object with a contacts array")
            count = contacts_db.replace(network, body.get("contacts"))
            self._write(200, {"network": network, "saved": True, "count": count})
            log.info("POST /contacts %s: saved %d contact(s)", network, count)
        except (contacts_db.ContactsError, json.JSONDecodeError, ValueError) as error:
            message = str(error) if isinstance(error, contacts_db.ContactsError | UnknownNetworkError) else _bad_body_message(error)
            self._write(400, {"error": message})
            log.warning("%s /contacts: 400 %s", method, type(error).__name__)
        except Exception as error:  # noqa: BLE001
            self._write(500, {"error": "The contacts database could not be read or written. Check that general.db in the repository root can be written to, then try again."})
            log.error("%s /contacts: 500 %s", method, type(error).__name__)

    def _private_words(self, method: str) -> None:
        """GET /private-words reads the user's always-private words; POST replaces them with {"words": [...]}.

        Settings > Private words on the page is the only writer; no agent tool reaches this. The words are
        never logged, only counts.
        """
        try:
            if method == "GET":
                words = private_words_db.load()
                self._write(200, {"words": words})
                log.info("GET /private-words: %d word(s)", len(words))
                return
            if not self._json_body_allowed(JSON_ONLY_MESSAGE):
                return
            length = self._content_length()
            if length <= 0 or length > PRIVATE_WORDS_MAX_BODY:
                raise private_words_db.PrivateWordsError("request body must be between 1 byte and 20 KB")
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise private_words_db.PrivateWordsError("body must be an object with a words array")
            count = private_words_db.replace(body.get("words"))
            self._write(200, {"saved": True, "count": count})
            log.info("POST /private-words: saved %d word(s)", count)
        except (private_words_db.PrivateWordsError, json.JSONDecodeError, ValueError) as error:
            message = str(error) if isinstance(error, private_words_db.PrivateWordsError) else _bad_body_message(error)
            self._write(400, {"error": message})
            log.warning("%s /private-words: 400 %s", method, type(error).__name__)
        except Exception as error:  # noqa: BLE001
            self._write(500, {"error": "The private words could not be read or saved. Check that general.db in the repository root can be written to, then try again."})
            log.error("%s /private-words: 500 %s", method, type(error).__name__)

    def _chats(self, method: str) -> None:
        """The page's chats (chats_db.py): GET /chats lists them, POST /chats {"id", "title"} adds one,
        GET, PATCH {"title", "renamed", "model"} and DELETE /chats/<id> read, change or delete one, and
        PUT /chats/<id>/entries/<entryId> saves one entry. Contents are never logged, only the route."""
        parts = urlsplit(self.path).path.strip("/").split("/")
        route = f"{method} /chats" + "/<id>" * (len(parts) > 1) + "/entries/<id>" * (len(parts) == 4)
        try:
            body: dict[str, Any] = {}
            if method in ("POST", "PATCH", "PUT"):
                if not self._json_body_allowed(JSON_ONLY_MESSAGE):
                    return
                body = self._read_json_body(CHATS_MAX_BODY)
            if parts == ["chats"] and method == "GET":
                self._write(200, {"chats": chats_db.list_chats()})
            elif parts == ["chats"] and method == "POST":
                self._write(200, chats_db.create_chat(body.get("id"), body.get("title")))
            elif len(parts) == 2 and method == "GET":
                self._write(200, chats_db.get_chat(parts[1]))
            elif len(parts) == 2 and method == "PATCH":
                model = {"model": body["model"]} if "model" in body else {}
                chats_db.update_chat(parts[1], body.get("title"), body.get("renamed"), **model)
                self._write(200, {"saved": True})
            elif len(parts) == 2 and method == "DELETE":
                self._write(200, {"deleted": chats_db.delete_chat(parts[1])})
            elif len(parts) == 4 and parts[2] == "entries" and method == "PUT":
                if body.get("id") != parts[3]:
                    raise chats_db.ChatError(400, "The entry id in the address and in the body must be the same.")
                chats_db.put_entry(parts[1], body)
                self._write(200, {"saved": True})
            else:
                self._write(404, {"error": "This chat address does not exist. Reload the page and try again."})
                return
            log.info("%s: 200", route)
        except (chats_db.ChatError, documents_db.DocumentError) as error:
            # error-message-ok: ChatError and DocumentError messages are fixed text, never contents
            self._write(error.status, {"error": str(error)})
            log.warning("%s: %d", route, error.status)
        except (json.JSONDecodeError, ValueError) as error:
            self._write(400, {"error": _bad_body_message(error)})
            log.warning("%s: 400 %s", route, type(error).__name__)
        except Exception as error:  # noqa: BLE001
            self._write(500, {"error": "The chats database could not be read or written. Check that general.db in the repository root can be written to, then try again."})
            log.error("%s: 500 %s", route, type(error).__name__)

    def _state(self, method: str) -> None:
        """The page's other saved values (state_db.py): GET /state reads them all, PUT /state/<key>
        {"value"} saves one and DELETE /state/<key> removes it. Values are never logged, only the key."""
        parts = urlsplit(self.path).path.strip("/").split("/")
        # Only a known key is logged: anything else is text from the request.
        key = parts[1] if len(parts) == 2 else None
        known = key is not None and (key in state_db.LIMITS or state_db.LIMIT_ORDERS.match(key))
        route = f"{method} /state" + ("" if key is None else f"/{key}" if known else "/<unknown>")
        try:
            if parts == ["state"] and method == "GET":
                self._write(200, {"values": state_db.load_all()})
            elif key is not None and method == "PUT":
                if not self._json_body_allowed(JSON_ONLY_MESSAGE):
                    return
                state_db.limit_for(key)  # an unknown key is refused before its body is read
                state_db.put(key, self._read_json_body(STATE_MAX_BODY).get("value"))
                self._write(200, {"saved": True})
            elif key is not None and method == "DELETE":
                self._write(200, {"deleted": state_db.delete(key)})
            else:
                self._write(404, {"error": "This address does not exist. Reload the page and try again."})
                log.warning("%s: 404", route)
                return
            log.info("%s: 200", route)
        except state_db.StateError as error:
            # error-message-ok: StateError messages are fixed text, never a value
            self._write(error.status, {"error": str(error)})
            log.warning("%s: %d", route, error.status)
        except documents_db.DocumentError as error:
            self._write(400, {"error": "The request was empty or too large. Reload the page and try again."})
            log.warning("%s: 400 %s", route, type(error).__name__)
        except (json.JSONDecodeError, ValueError) as error:
            self._write(400, {"error": _bad_body_message(error)})
            log.warning("%s: 400 %s", route, type(error).__name__)
        except Exception as error:  # noqa: BLE001
            self._write(500, {"error": "The page's saved values could not be read or written. Check that general.db in the repository root can be written to, then try again."})
            log.error("%s: 500 %s", route, type(error).__name__)

    def _session_keys(self, method: str) -> None:
        """Session keys for automatic payments (session_keys.py), held on this computer and never in the
        browser. GET /session-keys lists public info. POST /session-keys/<action> with {account, chainId}
        does create, info, remove, sign-transaction {transaction} or sign-typed-data {typedData}. The
        private key is never returned or logged; only the action is."""
        path = urlsplit(self.path).path
        action = path[len("/session-keys/"):] if path.startswith("/session-keys/") else ""
        # Only a known action is logged; an unknown one is never echoed back.
        route = f"{method} /session-keys/{action}" if action in _SESSION_KEY_ACTIONS else f"{method} /session-keys"
        try:
            if method == "GET" and path == "/session-keys":
                self._write(200, {"keys": session_keys.list_all()})
                log.info("GET /session-keys: 200")
                return
            if method != "POST" or action not in _SESSION_KEY_ACTIONS:
                self._write(404, {"error": "This address does not exist. Reload the page and try again."})
                log.warning("%s: 404", route)
                return
            if not self._json_body_allowed(JSON_ONLY_MESSAGE):
                return
            body = self._read_json_body(SESSION_KEYS_MAX_BODY)
            account, chain = body.get("account"), body.get("chainId")
            if action == "create":
                self._write(200, {"key": session_keys.create(account, chain)})
            elif action == "info":
                self._write(200, {"key": session_keys.info(account, chain)})
            elif action == "remove":
                self._write(200, {"removed": session_keys.remove(account, chain)})
            elif action == "sign-transaction":
                self._write(200, session_keys.sign_transaction(account, chain, body.get("transaction")))
            else:  # sign-typed-data
                self._write(200, session_keys.sign_typed_data(account, chain, body.get("typedData")))
            log.info("%s: 200", route)
        except session_keys.SessionKeyError as error:
            # error-message-ok: SessionKeyError messages are fixed text, never key material
            self._write(error.status, {"error": str(error)})
            log.warning("%s: %d", route, error.status)
        except (documents_db.DocumentError, json.JSONDecodeError, ValueError) as error:
            self._write(400, {"error": "The request was not valid JSON or was too large. Reload the page and try again."})
            log.warning("%s: 400 %s", route, type(error).__name__)
        except Exception as error:  # noqa: BLE001
            self._write(500, {"error": "The session key could not be read or written. Check that the user data folder can be written to, then try again."})
            log.error("%s: 500 %s", route, type(error).__name__)

    def _content_length(self) -> int:
        """The Content-Length header as a number (0 when missing). Raises ContentLengthError when it is not one."""
        try:
            return int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise ContentLengthError from None

    def _read_json_body(self, limit: int) -> dict[str, Any]:
        length = self._content_length()
        if length <= 0 or length > limit:
            raise documents_db.DocumentError(400, "BAD_REQUEST", "request body is empty or too large")
        body = json.loads(self.rfile.read(length))
        if not isinstance(body, dict):
            raise documents_db.DocumentError(400, "BAD_REQUEST", "body must be an object")
        return body

    def _document_error(self, route: str, error: Exception) -> None:
        if isinstance(error, documents_db.DocumentError):
            # error-message-ok: for developers; the page shows its own text for each code
            self._write(error.status, {"error": {"code": error.code, "message": str(error)}})
            log.warning("%s: %d %s", route, error.status, error.code)
        elif isinstance(error, (json.JSONDecodeError, ValueError)):
            # error-message-ok: for developers; the page shows its own text for each code
            self._write(400, {"error": {"code": "BAD_REQUEST", "message": _bad_body_message(error)}})
            log.warning("%s: 400 %s", route, type(error).__name__)
        else:
            self._write(500, {"error": {"code": "INTERNAL", "message": "The document database could not be read or written. Check that general.db in the repository root can be written to, then try again."}})
            log.error("%s: 500 %s", route, type(error).__name__)

    def _store_document(self) -> None:
        """POST /documents: the document reader stores one checked document (documents_db.put).
        Only with DOCUMENT_STORE_TOKEN, from this computer and never from a page (no Origin)."""
        refusal = check_request(
            self.headers, port=self.server.server_address[1], origins=frozenset(),
            token_header=DOCUMENT_STORE_TOKEN_HEADER, token=document_store_token(),
        )  # fmt: skip
        if refusal is not None or self.headers.get("Origin") is not None:
            log.warning("refused POST /documents: %s", _REFUSAL_LOG.get(refusal, "a page may not store documents"))
            self._write(403, {"error": {"code": "FORBIDDEN", "message": "Only the document reader may store documents."}})
            return
        if not self._json_body_allowed(JSON_ONLY_MESSAGE):
            return
        try:
            doc_id = documents_db.put(self._read_json_body(DOCUMENTS_MAX_BODY))
            self._write(200, {"documentId": doc_id, "stored": True})
            log.info("POST /documents: stored")  # never the text
        except Exception as error:  # noqa: BLE001 - mapped to fixed codes
            self._document_error("POST /documents", error)

    def _document(self, path: str) -> None:
        """The page's document routes (CHAT_TOKEN): POST /documents/<id>/continue and /documents/<id>/read
        {"userRequest"} return metadata; POST /documents/intent returns visible text for local intent
        checks. Deleting a chat deletes its documents (DELETE /chats/<id>)."""
        if not self._json_body_allowed(JSON_ONLY_MESSAGE):
            return
        parts = path.strip("/").split("/")
        route = "POST /documents/intent" if path == "/documents/intent" else f"POST /documents/<id>/{parts[-1]}"
        try:
            body = self._read_json_body(DOCUMENT_REQUEST_MAX_BODY) if int(self.headers.get("Content-Length", "0") or 0) else {}
            if path == "/documents/intent":
                items = documents_db.intent_documents(body.get("chatId"), body.get("documentIds"))
                self._write(200, {"documents": items}, {"Cache-Control": "no-store"})
            elif len(parts) == 3 and parts[2] == "continue":
                self._write(200, documents_db.confirm(parts[1]))
            elif len(parts) == 3 and parts[2] == "read":
                self._write(200, documents_db.read_for_page(parts[1], body.get("userRequest", "")))
            else:
                raise documents_db.DocumentError(404, "NOT_FOUND", "no such route")
            log.info("%s: 200", route)
        except Exception as error:  # noqa: BLE001 - mapped to fixed codes
            self._document_error(route, error)

    def _document_crop(self, path: str) -> None:
        """GET /documents/<id>/crops/<n> (CHAT_TOKEN, as /read): one cut-out of where a payment value or a
        finding shows, as image/png (documents_db.crop_png says when). Never sent to the model."""
        parts = path.strip("/").split("/")
        route = "GET /documents/<id>/crops/<n>"
        try:
            if len(parts) != 4 or parts[2] != "crops" or not parts[3].isdigit() or len(parts[3]) > 3:
                raise documents_db.DocumentError(404, "NOT_FOUND", "no such route")
            png = documents_db.crop_png(parts[1], int(parts[3]))
        except Exception as error:  # noqa: BLE001 - mapped to fixed codes
            self._document_error(route, error)
            return
        net_log.inbound("Chat server", self.command, self.path, self.client_address, self.server.server_address, 200)
        self.send_response(200)
        self._headers()
        self.send_header("Content-Type", "image/png")
        self.send_header("Content-Length", str(len(png)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(png)
        log.info("%s: 200", route)

    def _activity(self, method: str) -> None:
        """GET /activity?network=x[&limit=n] lists the assistant's transactions, newest first; POST adds
        or updates one proposal's row with {"activity": {...}}. A record for the user to read only:
        nothing reads it back into a decision and it never reaches the model. Rows are not logged.
        """
        query = parse_qs(urlsplit(self.path).query)
        try:
            network = network_for((query.get("network") or [None])[0])
            if method == "GET":
                limit = int((query.get("limit") or ["100"])[0])
                self._write(200, {"network": network, "activity": activity_db.recent(network, limit)})
                return
            if not self._json_body_allowed(JSON_ONLY_MESSAGE):
                return
            if method == "CLEAR":
                # POST /activity/clear?network=x: the user pressed Clear activity in Settings.
                removed = activity_db.clear(network)
                self._write(200, {"network": network, "cleared": removed})
                log.info("POST /activity/clear %s: removed %d row(s)", network, removed)
                return
            length = self._content_length()
            if length <= 0 or length > ACTIVITY_MAX_BODY:
                raise contacts_db.ContactsError("request body must be between 1 byte and 10 KB")
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise contacts_db.ContactsError("body must be an object with an activity entry")
            activity_db.record(network, body.get("activity"))
            self._write(200, {"network": network, "saved": True})
            log.info("POST /activity %s: saved", network)
        except (contacts_db.ContactsError, json.JSONDecodeError, ValueError) as error:
            message = str(error) if isinstance(error, contacts_db.ContactsError | UnknownNetworkError) else _bad_body_message(error)
            self._write(400, {"error": message})
            log.warning("%s /activity: 400 %s", method, type(error).__name__)
        except Exception as error:  # noqa: BLE001
            self._write(500, {"error": "The activity database could not be read or written. Check that general.db in the repository root can be written to, then try again."})
            log.error("%s /activity: 500 %s", method, type(error).__name__)

    def _turns(self, method: str) -> None:
        """Debug mode only (404 otherwise): GET /turns?session=id reads one chat's turn records; POST
        adds one with {"turn": {...}} (turn_log.py). Records are never logged."""
        if not debug_mode():
            self._write(404, {"error": "The turn log exists only in debug mode. Set app.debug = true in ethps.local.toml and restart ETHPS."})
            return
        try:
            session = (parse_qs(urlsplit(self.path).query).get("session") or [""])[0]
            if method == "GET":
                self._write(200, {"turns": turn_log.read(session)})
                return
            if not self._json_body_allowed(JSON_ONLY_MESSAGE):
                return
            length = self._content_length()
            if length <= 0 or length > turn_log.MAX_RECORD_BYTES:
                raise turn_log.TurnLogError("request body must be between 1 byte and 1 MB")
            body = json.loads(self.rfile.read(length))
            turn_log.append(session, body.get("turn") if isinstance(body, dict) else None)
            self._write(200, {"saved": True})
        except (turn_log.TurnLogError, json.JSONDecodeError, ValueError) as error:
            self._write(400, {"error": TURN_LOG_BAD_REQUEST})
            log.warning("%s /turns: 400 %s", method, type(error).__name__)
        except OSError as error:
            self._write(500, {"error": "The turn log in .ethps-local/turns could not be read or written."})
            log.error("%s /turns: 500 %s", method, type(error).__name__)

    def _write(
        self, status: int, payload: dict[str, Any], extra_headers: dict[str, str] | None = None
    ) -> None:
        data = json.dumps(payload).encode()
        if urlsplit(self.path).path != "/debug/network":
            net_log.inbound("Chat server", self.command, self.path, self.client_address, self.server.server_address, status)
        self.send_response(status)
        self._headers()
        for name, value in (extra_headers or {}).items():
            self.send_header(name, value)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _write_bytes(self, status: int, data: bytes) -> None:
        """A JSON body passed on as the node sent it (the light client's beacon data)."""
        net_log.inbound("Chat server", self.command, self.path, self.client_address, self.server.server_address, status)
        self.send_response(status)
        self._headers()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _headers(self) -> None:
        origin = self.headers.get("Origin")
        if origin is not None and origin in allowed_origins():
            self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Headers", f"Content-Type, {TOKEN_HEADER}, {ALLOW_DIRECT_HEADER}")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
        self.send_header("X-ETHPS-Chat-Version", CHAT_API_VERSION)

    def log_message(self, format: str, *args: object) -> None:
        return


def _is_chats(path: str) -> bool:
    return path == "/chats" or path.startswith("/chats/")


def _is_state(path: str) -> bool:
    return path == "/state" or path.startswith("/state/")


def _ms(started: float) -> float:
    return (time.perf_counter() - started) * 1000


def log_level(value: str | None) -> tuple[int, bool]:
    """The level named by app.log_level / ETHPS_LOG_LEVEL (INFO if unset), and whether the name was valid."""
    name = (value or "INFO").strip().upper()
    level = logging.getLevelNamesMapping().get(name)
    return (level, True) if level is not None else (logging.INFO, False)


DEBUG_LOG_NAME = "chat-server.log"


def attach_debug_log(path: Path) -> None:
    """Debug mode only: also write this server's log lines to `path` (a copy of what the terminal shows,
    for reading afterwards). Those lines hold no user text, values, keys, prompts or answers (see the
    module docstring); the file is kept to ~2 MB (one old file) and is gitignored (.ethps-local/)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    handler = logging.handlers.RotatingFileHandler(path, maxBytes=1_000_000, backupCount=1, encoding="utf-8")
    handler.setFormatter(UtcFormatter("%(asctime)s %(levelname)-7s %(name)-17s %(message)s"))
    logging.getLogger().addHandler(handler)
    path.chmod(0o600)


def main() -> None:
    global _registry
    stop_like_ctrl_c()  # so the `finally` below also runs on SIGTERM and SIGHUP
    load_dotenv()  # first, so environment overrides of ethps.toml can come from .env
    try:
        settings.validate()  # every setting, so a wrong one stops the server now, not mid-chat
    except SettingsError as error:
        sys.exit(f"{error} Refusing to start.")
    level, valid = log_level(settings.get("app.log_level"))
    logging.basicConfig(
        level=level,
        format="%(asctime)s %(levelname)-7s %(name)-17s %(message)s",
        datefmt="%H:%M:%S",
    )
    if not valid:
        log.warning("ETHPS_LOG_LEVEL is not a log level (DEBUG, INFO, WARNING, ERROR); using INFO")
    if debug_mode():
        log_file = settings.data_dir() / ".ethps-local" / DEBUG_LOG_NAME
        attach_debug_log(log_file)
        log.info("debug mode: this log is also written to %s (UTC times)", log_file)
        log.info("debug mode: the Tor log (route of each request, Tor check) is %s",
                 start_tor_log("chat-server", load_egress()))  # fmt: skip
    try:
        check_setting()  # a proxy setting that cannot be used never means "send everything directly" (#260)
    except EgressConfigError as error:
        sys.exit(f"{error} Refusing to start.")
    if chat_token() is None:
        sys.exit(f"{TOKEN_ENV} must be set to at least {MIN_TOKEN_LEN} characters, and "
                 f"VITE_{TOKEN_ENV} to the same value (see .env.example). Refusing to start.")
    try:
        # network.rpc_url belongs to ethps.toml's network: an address the relay cannot use on the LLM_PROXY_URL
        # route stops the server.
        rpc_relay(settings.get("network.name"))
    except RelayConfigError as error:
        sys.exit(str(error))
    server = listen("ports.chat_server", "chat server")  # before the model loads: a taken port fails at once
    server.RequestHandlerClass = ChatHandler
    span_reader.start_loading()  # in the background, so the first message does not wait for it
    log.info("starting the model...")
    max_tokens = settings.get("model.max_tokens") or None  # 0 = model default
    providers = ProviderPool()
    _registry = AgentRegistry(
        AGENTS, providers, default_params=GenerateParams(max_tokens=max_tokens)
    )
    try:
        chat_agent()  # start the chat agent's model now, not on the first request
        _prepare_model()
        log.info("agents: %s", ", ".join(_registry.names()))
        info = _model_info()
        where = "leaves this machine" if info["data_leaves_machine"] else "stays on this machine"
        log.info("/chat -> %s, model %s (%s)", chat_agent_name(), info["model"], where)
        log_route()
        scope.start_loading()  # the topic check's classifier, in the background
        log.info("allowed browser origins: %s", ", ".join(sorted(allowed_origins())))
        log.info("rate limits: /chat %d a minute (%d at once)",
                 settings.get("rate_limits.chat_per_min"), MAX_CONCURRENT_CHATS)  # fmt: skip
        if debug_mode():
            log.warning("ETHPS_DEBUG is on: the page gets model exchanges and internal errors. "
                        "Testing only.")  # fmt: skip
        log.info("listening on http://%s:%d", *server.server_address)
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        asyncio.run_coroutine_threadsafe(providers.aclose(), _loop).result()


if __name__ == "__main__":
    main()
