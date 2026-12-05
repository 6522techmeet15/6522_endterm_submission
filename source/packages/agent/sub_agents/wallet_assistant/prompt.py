"""The wallet assistant's instructions: skills/*.md, one file per task (see agent_core/skills.py).

instructions.md and security.md go into every model call. For each new user message, a short routing
call (skills/router.md) asks the model which task skills the message needs; the answer call then carries
only those skills and their tools, or refusal.md and no tools for an off-topic message. documents.md
and hidden_values.md also come in whenever the app's own tags for them are in the chat. Small local
models could not fit the whole prompt, every tool's spec, the user's message and a document into their
context window.

To change what the assistant is told, edit the skill files; to add a task, add a file (its header names
its tools, and its description is what the router reads).
"""

from pathlib import Path

from agent_core.skills import load_skills

SKILLS = load_skills(Path(__file__).resolve().parent / "skills")

# The always-loaded skills: what every call carries (the agent adds its fixed rules and the canary after it).
SYSTEM_PROMPT = SKILLS.base_prompt()
# Every skill's text, for tests and checks that need all of it. Never sent to a model as one.
FULL_PROMPT = SKILLS.full_prompt()
