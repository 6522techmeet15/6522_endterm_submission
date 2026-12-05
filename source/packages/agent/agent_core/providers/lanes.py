"""One model reached through a separate server per kind of call (`GenerateParams.lane`), for zkAPI with Tor (#298).

A zkAPI client's deposit holds one key at a time, and a new key waits for the previous one to settle (about a
minute right after it was used). With Tor the client keeps a key only for a call that continues the previous
call's messages. The routing call, the answer and the intent judge each start differently, so through one
client every one of them buys a new key and waits for the last.

With one client per kind of call, each client sees calls that belong together: the answer client the answer
and its tool rounds (they continue one another), the routing client one call per user message, the judge client
one call per payment check. A key is still never shared between two kinds of call.
"""

from __future__ import annotations

from agent_core.messages import Message, ToolSpec
from agent_core.providers.base import GenerateParams, Lane, ModelResponse, Provider, ProviderInfo


class LaneProvider(Provider):
    """Sends each call to the provider of its lane; a lane without one goes to the "chat" provider."""

    def __init__(self, lanes: dict[Lane, Provider]):
        if "chat" not in lanes:
            # error-message-ok: developer-facing, a wrong configuration caught at startup
            raise ValueError("a LaneProvider needs a chat lane")
        chat_info = lanes["chat"].info()
        for lane, provider in lanes.items():
            if provider.info().data_leaves_machine != chat_info.data_leaves_machine:
                # error-message-ok: developer-facing: every lane must be marked like the chat's, which the page shows
                raise ValueError(f"the {lane} lane must leave the machine exactly when the chat lane does")
        self.lanes = lanes

    def info(self) -> ProviderInfo:
        # The chat lane's: the same model and route for every lane.
        return self.lanes["chat"].info()

    def provider_for(self, lane: Lane) -> Provider:
        return self.lanes.get(lane) or self.lanes["chat"]

    async def generate(
        self,
        messages: list[Message],
        tools: list[ToolSpec],
        params: GenerateParams | None = None,
    ) -> ModelResponse:
        return await self.provider_for(params.lane if params else "chat").generate(messages, tools, params)

    async def prepare(self, system: str, tools: list[ToolSpec]) -> None:
        await self.lanes["chat"].prepare(system, tools)

    async def aclose(self) -> None:
        errors: list[BaseException] = []
        for provider in self.lanes.values():
            try:
                await provider.aclose()
            except Exception as error:  # noqa: BLE001 - close every lane, then raise the first failure
                errors.append(error)
        if errors:
            raise errors[0]
