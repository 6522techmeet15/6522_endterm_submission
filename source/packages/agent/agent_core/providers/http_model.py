"""Provider for a model behind an HTTP API: Ollama (/api/chat), or llama-server or a hosted
OpenAI-compatible API such as OpenRouter (/v1/chat/completions).

Ollama uses its native API because its OpenAI-compatible route ignores `num_ctx`, which would
leave long conversations silently truncated at Ollama's default context size.
"""

import asyncio
import json
import logging
import re
import time
import uuid
from typing import Any, Literal
from urllib.parse import urlparse

import httpx

from agent_core import net_log, settings
from agent_core.messages import (
    Message,
    Part,
    ReasoningPart,
    TextPart,
    ToolCallPart,
    ToolSpec,
    Usage,
    arguments_object,
)
from agent_core.providers.base import (
    Company,
    GenerateParams,
    ModelKeyRefusedError,
    ModelPrivateConnectionError,
    ModelResponse,
    ModelServiceUnavailableError,
    Provider,
    ProviderError,
    ProviderInfo,
    StopReason,
)
from agent_core.providers.egress import (
    CIRCUIT_RETRIES,
    PROXY_FAILURES,
    Egress,
    describe_route,
    direct_allowed,
    exit_refused,
    fresh_circuit,
    is_loopback,
    load_egress,
    note_direct,
    note_sent,
    refused,
    scrub_request_headers,
    tor_log,
    user_names_known,
)
from agent_core.providers.fallback import request_tag
from agent_core.tool_text import call_of, whole_json

Api = Literal["openai", "ollama"]
#: How a hosted OpenAI-compatible API takes reasoning settings: OpenRouter (also the zkAPI client and any other
#: server) its `reasoning` object; OpenAI and Google their own `reasoning_effort`, with thinking inside the token limit.
Dialect = Literal["openrouter", "openai", "gemini"]

log = logging.getLogger(__name__)

#: Seconds to wait before each new try when the zkAPI client could not load zkAPI's model policy (#507): a short outage
#: on zkAPI's side, and its error says to retry. The client answers so before it buys a key or asks the model, so a
#: new try pays nothing twice.
POLICY_RETRY_WAITS_S: tuple[float, ...] = (3.0, 10.0)


def server_name(base_url: str, api: Api) -> str:
    """How error messages name a server when the caller gives no name: "Ollama", or "the model
    server at <host>". Never the full URL: the log keeps an error's first words (see server.py)."""
    if api == "ollama":
        return "Ollama"
    return f"the model server at {urlparse(base_url).hostname or base_url}"


#: Hosted OpenAI-compatible servers by host; any other hosted server is "other".
_COMPANIES: dict[str, Company] = {
    "openrouter.ai": "openrouter",
    "api.openai.com": "openai",
    "api.anthropic.com": "anthropic",
}


def company_of(host: str | None) -> Company:
    """Who runs a hosted server, from its host name (ProviderInfo.company)."""
    return _COMPANIES.get((host or "").lower(), "other")


class HttpModelProvider(Provider):
    def __init__(
        self,
        base_url: str,
        model: str,
        api: Api,
        num_ctx: int,
        timeout: float = 600,  # local generation can be slow, especially on CPU
        transport: httpx.AsyncBaseTransport | None = None,  # for tests
        api_key: str = "",  # sent as a Bearer token, for hosted OpenAI-compatible APIs
        think: bool | None = None,  # local models: False turns off a reasoning model's thinking
        name: str = "",  # names the server in errors, e.g. "OpenRouter"; default: server_name()
        egress: Egress | None = None,  # the route for a hosted server; None reads LLM_PROXY_URL
        gateway: Company | None = None,  # a local gateway to this hosted company (the zkAPI client)
        chat_path: str = "/v1/chat/completions",  # api "openai": relative to base_url
        dialect: Dialect = "openrouter",  # a hosted api "openai" server: see Dialect
        local: bool = False,  # a local model server (Ollama, llama-server); see info()
        keep_alive_min: int = 0,  # Ollama: minutes it keeps the model loaded after a call; 0 = its default
    ):
        self.name = name or server_name(base_url, api)
        # A gateway on this machine (the zkAPI client at 127.0.0.1) forwards to a hosted model: data
        # leaves the machine, so it must never count as local (local-only uses would accept it).
        self._gateway = gateway
        # An address on this machine does not make a model local: a proxy or gateway at 127.0.0.1 may
        # forward to OpenRouter. Only a provider built for a local model, at a loopback address, is.
        self._local = local and gateway is None
        self.think = think  # the default; GenerateParams.think overrides it per call
        self._always_thinks: bool | None = None  # Ollama only: asked once, on the first think=False
        self._no_structured_output = False  # Ollama only: set once it refuses `format` for this model (#448)
        self.model = model
        self.api = api
        self.chat_path = chat_path
        self.dialect = dialect
        # Ollama needs the same num_ctx on every request: a different value reloads the model.
        self.num_ctx = num_ctx
        self.keep_alive_min = keep_alive_min
        self._host = urlparse(base_url).hostname
        # A hosted server (OpenRouter) goes through LLM_PROXY_URL when it is set; a
        # server on this machine never does. trust_env=False: HTTPS_PROXY and the like in the shell
        # cannot change the route without notice (agent_core/providers/egress.py).
        route = egress if egress is not None else load_egress()
        self._route = route
        self._proxy = route.proxy_for(self._host, "model")
        # A SOCKS proxy that was not running yet: its address is worked out again before each request (#260).
        self._settled = self._proxy is None or user_names_known(route.proxy_url)
        self._new_client = lambda proxy: httpx.AsyncClient(
            base_url=base_url,
            timeout=httpx.Timeout(timeout, connect=5),
            transport=transport,
            proxy=proxy,
            trust_env=False,
            headers={"Authorization": f"Bearer {api_key}"} if api_key else None,
            # One fixed User-Agent instead of the library's name and version.
            event_hooks=_with_scrub(net_log.hooks(self.name, describe_route(proxy))),
        )
        self._client = self._new_client(self._proxy)
        self._direct: httpx.AsyncClient | None = None  # made when the proxy first fails

    def info(self) -> ProviderInfo:
        if self._gateway is not None:
            return ProviderInfo(runs_locally=False, data_leaves_machine=True, company=self._gateway, via="zkapi")
        local = self._local and is_loopback(self._host)
        # num_ctx is ours only on a local server; a hosted model has its own window.
        return ProviderInfo(
            runs_locally=local,
            data_leaves_machine=not local,
            context_window=self.num_ctx if local else None,
            company="local" if local else company_of(self._host),
        )

    async def generate(
        self,
        messages: list[Message],
        tools: list[ToolSpec],
        params: GenerateParams | None = None,
    ) -> ModelResponse:
        params = params or GenerateParams()
        think = params.think if params.think is not None else self.think
        if self.api == "ollama":
            if think is False and await self._ollama_always_thinks():
                think = None
            if self._no_structured_output:
                params = params.model_copy(update={"response_schema": None})
            body = _ollama_request(self.model, self.num_ctx, messages, tools, params, think, self.keep_alive_min)
            try:
                data = await self._post("/api/chat", body)
            except ProviderError as error:
                if "format" not in body or not structured_output_refused(error):
                    raise
                # Some models cannot do structured output in Ollama (qwen3.5:9b: 501, #448). The agent asks for
                # the format in the prompt and checks the reply anyway, so ask again without it, and from now on.
                log.warning("%s cannot do structured output, so the reply format is checked in code", self.model)
                self._no_structured_output = True
                del body["format"]
                data = await self._post("/api/chat", body)
            response = _ollama_response(data)
        else:
            if self._local:
                body = _openai_request(self.model, messages, tools, params, think=think)
            else:
                # A hosted model has no thinking switch: think=False asks for its least effort instead.
                effort = params.effort or (_LEAST_EFFORT[self.dialect] if think is False else None)
                body = _openai_request(self.model, messages, tools, params, effort=effort, dialect=self.dialect)
            response = _openai_response(await self._post(self.chat_path, body), self.name)
        offered = {t.name for t in tools} if params.tool_choice != "none" else set()
        return recover_text_tool_calls(response, offered)

    async def prepare(self, system: str, tools: list[ToolSpec]) -> None:
        """A local server: one call of a single token with this system prompt and these tools, so the model is
        loaded and the prompt's start is read before the first message (both take seconds on a local model),
        and later calls that start the same way reuse that work. A hosted server: nothing to get ready. A
        failure is only logged: the first message then waits as it would have."""
        if not self.info().runs_locally:
            return
        started = time.perf_counter()
        try:
            await self.generate([Message.system(system), Message.user("hi")], tools, GenerateParams(max_tokens=1))
        except ProviderError as error:
            log.warning("%s: could not get the model ready: %s", self.name, str(error).split(":", 1)[0])
            return
        log.info("%s: model ready, %.0fms", self.name, (time.perf_counter() - started) * 1000)

    async def _ollama_always_thinks(self) -> bool:
        """Some models always think (e.g. Qwen3 "Thinking" builds). For them, think=False does not
        stop the thinking; it only stops Ollama from separating it, so it leaks into the answer.
        Ask Ollama once; for such a model, think=False is dropped and the model's default used."""
        if self._always_thinks is None:
            self._always_thinks = False
            try:
                show = await self._post("/api/show", {"model": self.model})
            except ProviderError as e:
                log.warning(
                    "could not ask Ollama whether %s can turn thinking off: %s", self.model, e
                )
                return False
            if always_thinks(show):
                log.warning("%s always thinks, so think=false is ignored for it", self.model)
                self._always_thinks = True
        return self._always_thinks

    async def aclose(self) -> None:
        await self._client.aclose()
        if self._direct is not None:
            await self._direct.aclose()

    async def _settle(self) -> None:
        """The proxy's address again, now that the proxy may answer whether it takes SOCKS user names
        (egress.user_names_known); a new client when it changed. The question waits up to
        egress.PROBE_TIMEOUT_S, so it runs off the event loop."""
        proxy = await asyncio.to_thread(self._route.proxy_for, self._host, "model")
        self._settled = user_names_known(self._route.proxy_url)
        if proxy == self._proxy:
            return
        old, self._proxy, self._client = self._client, proxy, self._new_client(proxy)
        await old.aclose()

    async def _send(self, path: str, body: dict[str, Any]) -> httpx.Response:
        """Through the proxy when one is set. When it cannot be used, nothing is sent
        (ModelPrivateConnectionError) unless the user allowed this request to go directly (#260). A
        timeout while the model answers is not a proxy failure: that is the model being slow."""
        if not self._settled:
            await self._settle()
        try:
            response = await self._client.post(path, json=body)
        except PROXY_FAILURES:
            if not self._proxy:
                raise
            if not direct_allowed():
                # It asks the proxy whether it answers (up to PROBE_TIMEOUT_S): off the event loop.
                error = await asyncio.to_thread(refused, f"{self.name} ({self._host})", self._proxy)
                raise ModelPrivateConnectionError(error.what, error.reason) from None
        else:
            if self._proxy and exit_refused(response.status_code, response.headers, api=True):
                return await self._past_refused_exit(path, body)
            if not is_loopback(self._host):
                note_sent(f"{self.name} ({self._host})", self._proxy)
            return response
        note_direct(f"{self.name} ({self._host})")
        if self._direct is None:
            self._direct = self._new_client(None)
        return await self._direct.post(path, json=body)

    async def _past_refused_exit(self, path: str, body: dict[str, Any]) -> httpx.Response:
        """The service answered the Tor exit with a block page (Google refuses many Tor exits for Gemini): tried
        again on fresh circuits, which leave through other exits. When every one is refused, nothing more is
        sent: ModelPrivateConnectionError ("unreachable"), so the page says the private connection could not
        reach the AI service, not that the model failed; directly only with the user's OK (#260)."""
        what = f"{self.name} ({self._host})"
        assert self._proxy is not None
        for _ in range(CIRCUIT_RETRIES):
            alt = fresh_circuit(self._proxy)
            if alt == self._proxy:
                break  # no user name of ours: no other circuit to ask for
            async with self._new_client(alt) as client:
                try:
                    response = await client.post(path, json=body)
                except PROXY_FAILURES:
                    continue
            if not exit_refused(response.status_code, response.headers, api=True):
                tor_log.info("%s: through the proxy, on a fresh circuit (the first exit was refused)", what)
                note_sent(what, self._proxy)
                return response
        tor_log.warning("%s: NOT SENT, the service refused %d Tor exits", what, CIRCUIT_RETRIES + 1)
        if not direct_allowed():
            raise ModelPrivateConnectionError(what, "unreachable")
        note_direct(what)
        if self._direct is None:
            self._direct = self._new_client(None)
        return await self._direct.post(path, json=body)

    def _log_call(self, started: float, outcome: str, response: httpx.Response | None = None) -> None:
        """Debug mode (app.debug): one line per model call, so a request can be matched to the zkAPI
        client's own log (#200). The server, status, time and the server's request id: never a prompt,
        a reply, a key or a value."""
        if not settings.get("app.debug"):
            return
        ref = _reference(response) if response is not None else None
        log.info(
            "%smodel call: %s at %s%s, %s, %.0fms%s",
            request_tag(), self.name, self._client.base_url.netloc.decode().rsplit("@", 1)[-1], " (gateway to a hosted model: the zkAPI client)" if self._gateway else "",
            outcome, (time.monotonic() - started) * 1000, f", ref {ref}" if ref else "",
        )  # fmt: skip

    async def _post(self, path: str, body: dict[str, Any]) -> dict[str, Any]:
        retries = iter(POLICY_RETRY_WAITS_S if self._gateway is not None else ())
        while True:
            started = time.monotonic()
            try:
                response = await self._send(path, body)
            except httpx.HTTPError as e:
                self._log_call(started, f"failed ({type(e).__name__})")
                # error-message-ok: shown only in debug mode; normal mode shows the server's own message
                raise ProviderError(
                    f"Could not reach {self.name}. Check that it is running: {e!r}"
                ) from e
            self._log_call(started, f"status {response.status_code}", response)
            if not _policy_unavailable(response) or (wait := next(retries, None)) is None:
                break
            log.warning("%s%s could not load zkAPI's model policy; trying again in %g s", request_tag(), self.name, wait)
            await asyncio.sleep(wait)
        if self._gateway is not None and _policy_unavailable(response):
            raise ModelServiceUnavailableError(
                f"{self.name} returned {response.status_code} model_policy_unavailable after {len(POLICY_RETRY_WAITS_S) + 1} tries: {response.text[:500]}"
            )  # error-message-ok: the client's own reply, shown only in debug mode
        if response.status_code == 401 and self._gateway is None:
            # A hosted model's provider refusing the key (zkAPI's client has its own answers, #507).
            raise ModelKeyRefusedError(
                f"{self.name} returned 401: {response.text[:500]}"
            )  # error-message-ok: the server's own reply, shown only in debug mode
        if response.status_code != 200:
            # The text before the first colon is all the log keeps (server.py), so it says who failed.
            raise ProviderError(
                f"{self.name} returned {response.status_code}: {response.text[:500]}"
            )  # error-message-ok: the server's own reply, shown only in debug mode
        try:
            return response.json()
        except ValueError as e:
            raise ProviderError(
                f"{self.name} returned a reply that is not JSON. Check that the address points to a model server."
            ) from e


def _policy_unavailable(response: httpx.Response) -> bool:
    """The zkAPI client's 502 `model_policy_unavailable`: it could not load zkAPI's model policy (#507)."""
    if response.status_code != 502:
        return False
    try:
        error = response.json().get("error")
    except (ValueError, AttributeError):
        return False
    return isinstance(error, dict) and error.get("code") == "model_policy_unavailable"


def _with_scrub(hooks: dict[str, list[Any]]) -> dict[str, list[Any]]:
    """The debug network log's hooks after the header scrub, so the log shows what was really sent."""
    return {"request": [scrub_request_headers, *hooks["request"]], "response": hooks["response"]}


#: Headers a server or gateway may use to name the request, in order. The zkAPI client's own header, if
#: it sends one, is added here once known (zkapi-local/serve.log shows request=N and key_ref).
_REFERENCE_HEADERS = ("x-request-id", "x-zkapi-request-id", "x-zkapi-key-ref")
_SAFE_REFERENCE = re.compile(r"[A-Za-z0-9._:-]{1,64}")


def _reference(response: httpx.Response) -> str | None:
    """The request id or key reference the server named in a header, if it looks like one."""
    for name in _REFERENCE_HEADERS:
        value = response.headers.get(name, "")
        if _SAFE_REFERENCE.fullmatch(value):
            return f"{name}={value}"
    return None


def _tool_defs(tools: list[ToolSpec]) -> list[dict[str, Any]]:
    # Both APIs use the OpenAI function-tool format.
    return [
        {
            "type": "function",
            "function": {"name": t.name, "description": t.description, "parameters": t.parameters},
        }
        for t in tools
    ]


def _parts(reasoning: str | None, text: str | None, calls: list[ToolCallPart]) -> list[Part]:
    parts: list[Part] = []
    if reasoning:
        parts.append(ReasoningPart(text=reasoning))
    if text:
        parts.append(TextPart(text=text))
    return parts + calls


# --- llama-server: OpenAI-compatible /v1/chat/completions ---------------------------------------

_OPENAI_STOP: dict[str, StopReason] = {
    "stop": "end_turn",
    "length": "max_tokens",
    "tool_calls": "tool_use",
    "content_filter": "refusal",
}


#: The effort that asks a hosted reasoning model to think least: "none" is refused by models that always think.
_LEAST_EFFORT: dict[Dialect, str] = {"openrouter": "minimal", "gemini": "minimal", "openai": "low"}
#: OpenAI and Google count thinking inside the token limit, so a small limit (a judge's verdict) gets this on top.
REASONING_ROOM = 1024


def _openai_request(
    model: str,
    messages: list[Message],
    tools: list[ToolSpec],
    params: GenerateParams,
    think: bool | None = None,
    effort: str | None = None,
    dialect: Dialect = "openrouter",
) -> dict[str, Any]:
    """Chat Completions for llama-server (`think`) or a hosted API (`effort`, in its `dialect`). OpenAI's reasoning
    models refuse temperature and stop, and take max_completion_tokens; its strict message schema refuses
    reasoning_content."""
    vendor = dialect != "openrouter"
    out: list[dict[str, Any]] = []
    for m in messages:
        if m.role == "tool":
            out += [
                {"role": "tool", "tool_call_id": r.tool_call_id, "content": r.content}
                for r in m.tool_results
            ]
        elif m.role == "assistant":
            msg: dict[str, Any] = {"role": "assistant", "content": m.text or None}
            if m.reasoning and not vendor:
                msg["reasoning_content"] = (
                    m.reasoning
                )  # llama-server passes it to the chat template
            if m.tool_calls:
                # Gemini signs its tool calls (extra_content) and wants each signature sent back.
                extra = m.provider_state if isinstance(m.provider_state, dict) else {}
                msg["tool_calls"] = [
                    {
                        "id": c.id,
                        "type": "function",
                        "function": {"name": c.name, "arguments": c.arguments},
                        **({"extra_content": extra[c.id]} if c.id in extra else {}),
                    }
                    for c in m.tool_calls
                ]
            out.append(msg)
        else:
            out.append({"role": m.role, "content": m.text})

    body: dict[str, Any] = {"model": model, "messages": out, "stream": False}
    if think is not None:
        # llama-server hands this to the chat template. Templates of models that always think
        # ignore it, and llama-server still moves their thinking into reasoning_content.
        body["chat_template_kwargs"] = {"enable_thinking": think}
    if effort is not None:
        # OpenRouter's one reasoning setting for every vendor maps it to each model's own.
        body.update({"reasoning_effort": effort} if vendor else {"reasoning": {"effort": effort}})
    if tools:
        body["tools"] = _tool_defs(tools)
        body["tool_choice"] = params.tool_choice
    if params.max_tokens is not None:
        limit = params.max_tokens + (REASONING_ROOM if vendor else 0)
        body["max_completion_tokens" if dialect == "openai" else "max_tokens"] = limit
    if params.temperature is not None and dialect != "openai":
        body["temperature"] = params.temperature
    if params.stop and dialect != "openai":
        body["stop"] = params.stop
    if params.response_schema is not None:
        body["response_format"] = {
            "type": "json_schema",
            "json_schema": {"name": "output", "schema": params.response_schema},
        }
    return body


def _openai_response(data: dict[str, Any], server: str = "the model server") -> ModelResponse:
    try:
        choice = data["choices"][0]
        msg = choice["message"]
        calls: list[ToolCallPart] = []
        extra: dict[str, Any] = {}  # tool call id -> extra_content (Gemini's thought signature)
        for c in msg.get("tool_calls") or []:
            call = ToolCallPart(
                id=c.get("id") or _new_id(),
                name=c["function"]["name"],
                arguments=c["function"].get("arguments") or "{}",
            )
            calls.append(call)
            if c.get("extra_content"):
                extra[call.id] = c["extra_content"]
        counts = data.get("usage") or {}
        usage = Usage(input_tokens=counts.get("prompt_tokens", 0), output_tokens=counts.get("completion_tokens", 0))
        if msg.get("refusal") and not calls:  # OpenAI: the model declined, with its reason instead of content
            return ModelResponse(parts=[TextPart(text=str(msg["refusal"]))], usage=usage, stop_reason="refusal")
        return ModelResponse(
            parts=_parts(msg.get("reasoning_content"), msg.get("content"), calls),
            usage=usage,
            stop_reason="tool_use"
            if calls
            else _OPENAI_STOP.get(choice.get("finish_reason"), "other"),
            provider_state=extra or None,
        )
    except (KeyError, IndexError, TypeError, ValueError) as e:  # ValueError: pydantic validation
        raise ProviderError(
            f"{server} sent a reply this app cannot read. Check that it is an OpenAI-compatible server: {e!r}"
        ) from e


# --- Ollama: native /api/chat ------------------------------------------------------------------

_OLLAMA_STOP: dict[str, StopReason] = {"stop": "end_turn", "length": "max_tokens"}


def _ollama_request(
    model: str,
    num_ctx: int,
    messages: list[Message],
    tools: list[ToolSpec],
    params: GenerateParams,
    think: bool | None = None,
    keep_alive_min: int = 0,
) -> dict[str, Any]:
    names: dict[str, str] = {}  # tool_call_id -> tool name; Ollama labels tool results by name
    out: list[dict[str, Any]] = []
    for m in messages:
        if m.role == "tool":
            out += [
                {
                    "role": "tool",
                    "content": r.content,
                    "tool_name": names.get(r.tool_call_id, ""),
                    "tool_call_id": r.tool_call_id,
                }
                for r in m.tool_results
            ]
        elif m.role == "assistant":
            msg: dict[str, Any] = {"role": "assistant", "content": m.text}
            if m.reasoning:
                msg["thinking"] = m.reasoning
            if m.tool_calls:
                names.update({c.id: c.name for c in m.tool_calls})
                msg["tool_calls"] = [
                    {
                        "id": c.id,
                        "function": {"name": c.name, "arguments": arguments_object(c.arguments)},
                    }
                    for c in m.tool_calls
                ]
            out.append(msg)
        else:
            out.append({"role": m.role, "content": m.text})

    options: dict[str, Any] = {"num_ctx": num_ctx}
    if params.max_tokens is not None:
        options["num_predict"] = params.max_tokens
    if params.temperature is not None:
        options["temperature"] = params.temperature
    if params.stop:
        options["stop"] = params.stop

    body: dict[str, Any] = {"model": model, "messages": out, "stream": False, "options": options}
    if think is not None:
        body["think"] = think
    if keep_alive_min:
        # Unloading the model also drops its prompt cache, so the next call reads the whole prompt again.
        body["keep_alive"] = f"{keep_alive_min}m"
    if params.response_schema is not None:
        body["format"] = params.response_schema  # Ollama's structured outputs
    # Ollama has no tool_choice: "none" sends no tools; "required" can't be enforced.
    if tools and params.tool_choice != "none":
        body["tools"] = _tool_defs(tools)
    return body


def _ollama_response(data: dict[str, Any]) -> ModelResponse:
    try:
        msg = data["message"]
        calls = [
            ToolCallPart(
                id=c.get("id") or _new_id(),
                name=c["function"]["name"],
                arguments=json.dumps(c["function"].get("arguments") or {}),
            )
            for c in msg.get("tool_calls") or []
        ]
        return ModelResponse(
            parts=_parts(msg.get("thinking"), msg.get("content"), calls),
            usage=Usage(
                input_tokens=data.get("prompt_eval_count", 0),
                output_tokens=data.get("eval_count", 0),
            ),
            stop_reason="tool_use" if calls else _OLLAMA_STOP.get(data.get("done_reason"), "other"),
        )
    except (KeyError, TypeError, ValueError) as e:  # ValueError: pydantic validation
        raise ProviderError(
            f"Ollama sent a reply this app cannot read. Update Ollama, then try again: {e!r}"
        ) from e


def structured_output_refused(error: ProviderError) -> bool:
    # error-message-ok: a docstring for developers, not a message
    """Ollama's answer for a model that cannot follow `format`: 501 with "structured output is unavailable"
    (#448). Matched on the message _post builds, which keeps the status and the server's text."""
    # error-message-ok: reads the server's reply to decide on a retry; nothing here is shown to the user
    return " returned 501:" in str(error) and "structured output" in str(error)


def always_thinks(show: dict[str, Any]) -> bool:
    """True when Ollama's /api/show says the model thinks and can't turn it off."""
    thinking = show.get("thinking")
    values = thinking.get("values") if isinstance(thinking, dict) else None
    return (
        "thinking" in (show.get("capabilities") or [])
        and isinstance(values, list)
        and False not in values
    )


_TOOL_CALL_BLOCK = re.compile(r"<tool_call>\s*(.*?)\s*(?:</tool_call>|\Z)", re.DOTALL)


def recover_text_tool_calls(response: ModelResponse, offered: set[str]) -> ModelResponse:
    """Some local models (Qwen through Ollama or llama-server) sometimes write a tool call as text
    instead of the API's tool_calls field: `<tool_call>{"name": ..., "arguments": {...}}</tool_call>`,
    or the bare JSON object with nothing around it (agent_core/tool_text.py). Read such a reply as the
    tool calls it names. Only when it has no structured calls, every call parses and every name is a
    tool offered on this turn; otherwise it stays text. The calls go through the same checks as any
    other tool call."""
    if response.tool_calls or not offered:
        return response
    text = "".join(p.text for p in response.parts if isinstance(p, TextPart))
    blocks = _TOOL_CALL_BLOCK.findall(text)
    if blocks:
        values: list[Any] = []
        for block in blocks:
            try:
                values.append(json.loads(block))
            except ValueError:
                return response
        rest = _TOOL_CALL_BLOCK.sub("", text).strip()
    else:
        found = whole_json(text)  # the whole reply is the call(s), or it stays text
        if not found:
            return response
        values = [v for item in found for v in (item if isinstance(item, list) else [item])]
        rest = ""
    calls: list[ToolCallPart] = []
    for value in values:
        call = call_of(value)
        if call is None or call[0] not in offered:
            return response
        name, arguments = call
        args = arguments if isinstance(arguments, str) else json.dumps(arguments)
        calls.append(ToolCallPart(id=_new_id(), name=name, arguments=args))
    if not calls:
        return response
    reasoning = [p for p in response.parts if isinstance(p, ReasoningPart)]
    parts: list[Part] = [*reasoning, *([TextPart(text=rest)] if rest else []), *calls]
    log.info("read %d tool call(s) the model wrote as text", len(calls))
    return ModelResponse(parts=parts, usage=response.usage, stop_reason="tool_use")


def _new_id() -> str:
    return f"call_{uuid.uuid4().hex[:12]}"
