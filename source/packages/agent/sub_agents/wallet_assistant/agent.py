"""The wallet assistant: the agent behind the browser chat (apps/web)."""

from agent_core import AgentConfig, ModelChoice
from llm_guardrails.defaults import chat_input_guardrails, chat_output_guardrails
from llm_guardrails.scope import CodeOutputGuardrail, ScopeInputGuardrail
from sub_agents.wallet_assistant.output import WalletAssistantOutput
from sub_agents.wallet_assistant.prompt import SKILLS
from sub_agents.wallet_assistant.tools import TOOLS

CONFIG = AgentConfig(
    name="wallet_assistant",
    description=(
        "Answers questions about the user's wallet (balances, approvals, permissions, addresses, "
        "activity) and proposes transfers, swaps and MetaMask requests (scheduled and recurring "
        "payments, batch payments, revokes, the panic button) for the user to "
        "review and approve."
    ),
    model=ModelChoice(),
    # The instructions in parts (skills/*.md): each call carries the always-loaded skills (instructions.md,
    # security.md) plus the skills a routing call picks for the request, and offers only their tools.
    skills=SKILLS,
    tools=TOOLS,
    output_type=WalletAssistantOutput,
    # The topic check last: a message with a key in it is refused for the key, before anything reads it.
    input_guardrails=[*chat_input_guardrails(TOOLS), ScopeInputGuardrail()],
    output_guardrails=[*chat_output_guardrails(TOOLS), CodeOutputGuardrail()],
    # The newest user message's tag says when it was sent (agent_core/untrusted.py SENT_AT), so every model knows
    # today's date: qwen3:8b guessed the year instead of calling get_current_time (#400), and a tool call the app made
    # for it led qwen3:1.7b to answer about the time instead of the request (#554).
    tag_user_messages=True,
)
