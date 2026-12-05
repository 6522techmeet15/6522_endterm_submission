"""Chat with the configured model in the terminal. Settings: ethps.toml [model].

    uv run python chat.py

Type /quit (or Ctrl+C) to exit. A llama-server started here is stopped on exit.
"""

import asyncio

from agent_core.agent import Agent, AgentConfig
from agent_core.io import AgentInput
from agent_core.messages import Message
from agent_core.providers.base import ProviderError
from agent_core.providers.config import ModelChoice
from agent_core.providers.factory import provider_for
from agent_core.settings import load_dotenv

CONFIG = AgentConfig(
    name="terminal_chat",
    description="Plain terminal chat for trying the configured model. No tools.",
    system_prompt="You are a helpful assistant. Be concise.",
    input_guardrails=(),
    output_guardrails=(),
)


async def main() -> None:
    print("Starting the model...")
    load_dotenv()
    provider, runtime = await asyncio.to_thread(provider_for, ModelChoice())
    agent = Agent(CONFIG, provider)
    messages: list[Message] = []
    try:
        print("Ready. Type /quit to exit.")
        while True:
            try:
                line = input("> ").strip()
            except EOFError:
                break
            if line == "/quit":
                break
            if not line:
                continue
            try:
                out = await agent.run(AgentInput(message=line, history=messages))
            except ProviderError as e:
                print(f"error: {e}")
                continue
            print(out.output.text if out.output is not None else f"[{out.stop_reason}]")
            messages = out.trace
    finally:
        await provider.aclose()
        if runtime:
            runtime.shutdown()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
