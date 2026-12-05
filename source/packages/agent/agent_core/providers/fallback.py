"""A model with a local stand-in: when the main model fails (the zkAPI client is down, out of funds, or
its route is broken), the request is answered by the local model instead, so the chat keeps working
with fewer features and nothing leaves the machine.

Which request fell back is kept per request (a context variable), so the server can tell the page and
the chat can say so. The page must never show a local answer as if the hosted model gave it.
"""

from __future__ import annotations

import logging
from contextvars import ContextVar

from agent_core import settings
from agent_core.messages import Message, ToolSpec
from agent_core.providers.base import (
    GenerateParams,
    ModelResponse,
    Provider,
    ProviderError,
    ProviderInfo,
)

log = logging.getLogger(__name__)

#: True once a model call in the current request was answered by the local stand-in.
_fell_back: ContextVar[bool] = ContextVar("fell_back", default=False)


#: The chat server's request number (#N in its log) while a model call is made for it, so the debug
#: log's model-call lines can be matched to the request line they belong to.
_request_id: ContextVar[int | None] = ContextVar("request_id", default=None)


def start_request(request_id: int | None = None) -> None:
    """Call at the start of each request, in the task that runs it."""
    _fell_back.set(False)
    _request_id.set(request_id)


def request_tag() -> str:
    """"#N " for the current request, or "" outside one."""
    number = _request_id.get()
    return f"#{number} " if number is not None else ""


def fell_back() -> bool:
    """Whether a model call in the current request was answered by the local stand-in."""
    return _fell_back.get()


class FallbackProvider(Provider):
    def __init__(self, main: Provider, local: Provider):
        if local.info().data_leaves_machine:
            # error-message-ok: developer-facing, a wrong configuration caught at startup
            raise ValueError("the fallback model must run on this machine")
        self.main = main
        self.local = local

    def info(self) -> ProviderInfo:
        # The main model's: where data goes when everything works (the page's route note says so).
        return self.main.info()

    async def generate(
        self,
        messages: list[Message],
        tools: list[ToolSpec],
        params: GenerateParams | None = None,
    ) -> ModelResponse:
        try:
            return await self.main.generate(messages, tools, params)
        except ProviderError as error:
            # Only the error's type and first words: its text can name internal URLs.
            log.warning("main model failed (%s); answering from the local model", str(error).split(":", 1)[0])
            _fell_back.set(True)
            if settings.get("app.debug"):
                log.info("%smodel call: fallback=local, the local model answers for the main model", request_tag())
            return await self.local.generate(messages, tools, params)

    async def prepare(self, system: str, tools: list[ToolSpec]) -> None:
        await self.main.prepare(system, tools)

    async def aclose(self) -> None:
        try:
            await self.main.aclose()
        finally:
            await self.local.aclose()
