"""The user's current request: which messages of a conversation it is made of.

One definition for everything that reads "what the user asked for": the proposal check
(llm_guardrails/tool_calls.py) and skill routing (agent_core/skills.py).
"""

from collections.abc import Sequence

from agent_core.messages import Message, TextPart

# "yes", "the second one, please": an answer to the assistant's question, not a new request.
SHORT_REPLY_WORDS = 8
MAX_REQUEST_MESSAGES = 3


def _words(message: Message) -> int:
    return len(" ".join(p.text for p in message.parts if isinstance(p, TextPart)).split())


def current_request(messages: Sequence[Message]) -> list[Message]:
    """The messages of the user's current request, system messages left out: from the newest user
    message on and, while the user messages are short replies ("yes", "do it"), back to the user's
    last longer message, at most MAX_REQUEST_MESSAGES user messages. The assistant's messages and
    tool results in between are included; each reader picks the parts it needs."""
    messages = [m for m in messages if m.role != "system"]
    users = 0
    for i in range(len(messages) - 1, -1, -1):
        if messages[i].role != "user":
            continue
        users += 1
        if _words(messages[i]) > SHORT_REPLY_WORDS or users >= MAX_REQUEST_MESSAGES:
            return messages[i:]
    return messages
