"""The app's sub-agents. Each folder declares one agent: agent.py, prompt.py, tools.py, output.py.

scripts/new_agent.py adds an import below and a line to AGENTS. Keep the marker comment.
Each config is imported under an UPPER_CASE name: the folder's own name stays the package.
"""

from sub_agents.wallet_assistant.agent import CONFIG as WALLET_ASSISTANT

AGENTS = [
    WALLET_ASSISTANT,
    # new_agent.py: agents above this line
]
