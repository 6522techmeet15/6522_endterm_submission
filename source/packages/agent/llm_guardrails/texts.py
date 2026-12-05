"""The pieces of text a guardrail scans, so nothing can hide in a tool call, a result or a field."""

from agent_core.io import AgentResult
from agent_core.messages import Message, TextPart, ToolCallPart, ToolResultPart


def message_texts(message: Message) -> list[str]:
    """Every piece of text a message carries, so nothing can hide in a tool call or result."""
    texts = []
    for part in message.parts:
        if isinstance(part, ToolResultPart):
            texts.append(part.content)
        elif isinstance(part, ToolCallPart):
            texts.append(part.arguments)
        else:  # a text part or a reasoning part
            texts.append(part.text)
    return texts


def output_strings(value: object) -> list[str]:
    """Every string inside a dumped output, dict keys included, so each is scanned as its own text
    (dumping the whole output to JSON would escape newlines and split a seed phrase's words)."""
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        return [s for k, v in value.items() for s in (*output_strings(k), *output_strings(v))]
    if isinstance(value, list):
        return [s for v in value for s in output_strings(v)]
    return []


def call_words(out: AgentResult) -> list[str]:
    """The words a step wrote with its tool calls. The page shows them and may end the turn with them as the
    answer, so the reply checks read them like a final answer. Empty when the step has an output (read
    that instead) or no calls."""
    last = out.trace[-1] if out.trace else None
    if out.output is not None or not out.tool_calls or last is None or last.role != "assistant":
        return []
    return [p.text for p in last.parts if isinstance(p, TextPart)]


def new_tool_results(history: list[Message]) -> list[Message]:
    """The tool results at the end of the conversation: what came back since the model last asked
    (or, on a turn's first step, what the server read for the user's new message). Earlier turns
    were checked when they were new, so the input checks look only at these."""
    start = len(history)
    while start > 0 and history[start - 1].role == "tool":
        start -= 1
    return history[start:]


def current_turn(trace: list[Message]) -> list[Message]:
    """The messages after the model's last final answer (an assistant message with no tool calls):
    what the current turn added. Earlier turns ended in such an answer and were checked then, so
    they are left out. Cutting at the user's message instead would skip tool results sent just
    before it, which no input check sees either. A final answer at the very end is the one being
    checked, so the search starts before it. With no earlier final answer the trace is returned whole.
    This trusts the earlier turns the caller sends back: the chat server keeps no conversation
    between steps, so a client that edited the history could hide a result behind a forged answer."""

    def is_final(m: Message) -> bool:
        return m.role == "assistant" and not any(isinstance(p, ToolCallPart) for p in m.parts)

    end = len(trace) - 1 if trace and is_final(trace[-1]) else len(trace)
    for i in range(end - 1, -1, -1):
        if is_final(trace[i]):
            return trace[i + 1 :]
    return trace
