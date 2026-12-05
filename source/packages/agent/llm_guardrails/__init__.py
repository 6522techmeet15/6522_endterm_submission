"""The app's guardrail checks (secret detection, prompt-injection heuristics).

They implement the interfaces in agent_core.guardrails. Agents choose them in their AgentConfig;
most use defaults.py.
"""
