"""Only trusted history reaches the model (#409).

Text injected in one turn (a pasted email, a document, a tool result, or the model's own reply repeating them)
must not steer later turns. So of every turn before the current one, the model gets only:

- the user's own words: text pasted into the chat box (``<pasted>…</pasted>``) becomes PASTED_NOT_KEPT, and a
  message that looks pasted although the page did not mark it (a transcript, markup, several lines with
  addresses, a long text: ``looks_pasted``) becomes LOOKS_PASTED, its attachment tags kept;
- the page's records of what happened: its ``ethps_note`` calls and their results (each card's line, written by
  code from the real outcome, and the page's corrections);
- the assistant's own questions: an ``ask_clarification`` call the page rebuilt from its checked result, within the
  tool's limits, so the user's answer in the next message is read against what was asked;
- REPLY_NOT_KEPT where the model replied, so turns stay apart: a later message is never read as part of an
  earlier request (document_context.with_tagged_documents, span_reader/redaction.py ``_answers``).

The current turn (the latest request and everything after it, the tool loop included) is sent whole. An earlier
document is read again only by a fresh read_document call, whose result is untrusted data like any tool result.

The page builds the same history (apps/web/src/features/sessions/lib/entries.ts buildModelContext); this is the
second line, so a page bug or an older page cannot send the rest again.
"""

from __future__ import annotations

import json
import re

from agent_core.messages import Message, TextPart, ToolCallPart, ToolResultPart
from span_reader.redaction import answer_indexes

#: Must match the page's PASTED_NOT_KEPT, LOOKS_PASTED and REPLY_NOT_KEPT (entries.ts).
PASTED_NOT_KEPT = "(pasted text, not kept)"
LOOKS_PASTED = "(text that looks pasted, not kept)"
REPLY_NOT_KEPT = "(earlier reply, not kept)"
#: The page's notes (entries.ts NOTE_TOOL, notePair): a call with no arguments and an id the page made.
NOTE_TOOL = "ethps_note"
_NOTE_ID = re.compile(r"note-[A-Za-z0-9_-]{1,100}")
#: The assistant's questions (entries.ts askPairs): the one model tool call kept, as the page rebuilt it.
ASK_TOOL = "ask_clarification"
_ASK_ID = re.compile(r"ask-[A-Za-z0-9_-]{1,100}")

_PASTED = re.compile(r"<pasted>[\s\S]*?</pasted>")
#: The page's attachment tags (document_context._TAG), kept under a message that looks pasted.
_TAG = re.compile(r'<(?:document id="[0-9a-f]{32}" name|link id="[0-9a-f]{32}" url)="[^"]*"/>')
#: Chat transcripts ("User: …", "You: …") and mail headers.
_TRANSCRIPT = re.compile(r"^\s*(?:user|you|assistant|ai|bot|system|human|claude|chatgpt|from|subject)\s*:", re.I | re.M)
#: HTML or XML markup.
_MARKUP = re.compile(r"<\s*/?\s*(?:html|head|body|div|span|p|a|br|table|tr|td|ul|ol|li|script|style|img|meta|h[1-6])\b[^>]*>", re.I)
_ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}")
#: Longer than anyone types into a wallet chat.
LONG = 1000


def looks_pasted(text: str) -> bool:
    """Text the page did not mark as pasted that reads like something copied in."""
    lines_with_addresses = sum(1 for line in text.splitlines() if _ADDRESS.search(line))
    return bool(len(text) > LONG or _TRANSCRIPT.search(text) or _MARKUP.search(text) or lines_with_addresses >= 2)


def user_words(text: str) -> str:
    """An earlier user message as the model gets it: pasted parts replaced, the attachment tags kept."""
    text = _PASTED.sub(PASTED_NOT_KEPT, text)
    tags = _TAG.findall(text)
    words = _TAG.sub("", text).strip()
    if looks_pasted(words):
        words = LOOKS_PASTED
    return "\n".join([*([words] if words else []), *tags])


def current_turn_start(messages: list[Message]) -> int:
    """Where the current turn starts: the latest user message, or the one it answers (the page's answers to a
    saved-name question come in the next user message, with no model turn between). len(messages) when there is
    no user message."""
    users = [i for i, m in enumerate(messages) if m.role == "user"]
    if not users:
        return len(messages)
    answers = answer_indexes(messages)
    start = users[-1]
    while start in answers and start - 1 >= 0 and messages[start - 1].role == "user":
        start -= 1
    return start


def _is_note_call(message: Message) -> bool:
    return (
        message.role == "assistant"
        and bool(message.parts)
        and all(
            isinstance(p, ToolCallPart) and p.name == NOTE_TOOL and _NOTE_ID.fullmatch(p.id) and p.arguments.strip() in ("", "{}")
            for p in message.parts
        )
    )


def _is_note_result(content: str) -> bool:
    try:
        value = json.loads(content)
    except ValueError:
        return False
    notes = value.get("result", {}).get("notes") if isinstance(value, dict) and isinstance(value.get("result"), dict) else None
    return value.get("ok") is True and isinstance(notes, list) and all(isinstance(n, str) for n in notes)


def _asked(arguments: str) -> list | None:
    """The questions of an ask_clarification call, when they keep to the tool's own limits (tool-specs.ts)."""
    try:
        questions = json.loads(arguments).get("questions")
    except (ValueError, AttributeError):
        return None
    fits = isinstance(questions, list) and 1 <= len(questions) <= 4 and all(
        isinstance(q, dict) and set(q) == {"question", "choices"}
        and isinstance(q["question"], str) and 1 <= len(q["question"]) <= 300
        and isinstance(q["choices"], list) and 2 <= len(q["choices"]) <= 4
        and all(isinstance(c, str) and 1 <= len(c) <= 100 for c in q["choices"])
        for q in questions
    )  # fmt: skip
    return questions if fits else None


def _is_ask_pair(message: Message, after: Message) -> bool:
    """The page's ask_clarification call with its result, both holding exactly the same questions (entries.ts askPairs)."""
    if message.role != "assistant" or after.role != "tool" or len(message.parts) != 1 or len(after.parts) != 1:
        return False
    call, result = message.parts[0], after.parts[0]
    if not (isinstance(call, ToolCallPart) and call.name == ASK_TOOL and _ASK_ID.fullmatch(call.id)):
        return False
    if not (isinstance(result, ToolResultPart) and result.tool_call_id == call.id and not result.is_error):
        return False
    questions = _asked(call.arguments)
    try:
        value = json.loads(result.content)
    except ValueError:
        return False
    return questions is not None and value == {"ok": True, "result": {"status": "asked", "questions": questions}}


def _between_users(run: list[Message]) -> list[Message]:
    """What is kept of the messages between two earlier user messages: the page's note, the assistant's questions,
    then REPLY_NOT_KEPT when anything else came from the model. The page puts its note right after the user's message
    (entries.ts turnMessages), so a note call anywhere else is the model's and is dropped (``ethps_note`` is a
    declared tool the model can call too)."""
    kept: list[Message] = []
    replied = False
    i = 0
    while i < len(run):
        message = run[i]
        after = run[i + 1] if i + 1 < len(run) else None
        if i == 0 and _is_note_call(message) and after is not None and after.role == "tool":
            ids = {p.id for p in message.parts if isinstance(p, ToolCallPart)}
            results = [p for p in after.parts if isinstance(p, ToolResultPart)]
            if {p.tool_call_id for p in results} == ids and all(_is_note_result(p.content) for p in results):
                kept += [message, Message(role="tool", parts=results)]
                i += 2
                continue
        if after is not None and _is_ask_pair(message, after):
            kept += [message, after]
            i += 2
            continue
        replied = replied or message.role == "assistant"
        i += 1
    return [*kept, *([Message(role="assistant", parts=[TextPart(text=REPLY_NOT_KEPT)])] if replied else [])]


def trusted_history(messages: list[Message]) -> list[Message]:
    """``messages`` with every turn before the current one cut down to what is trusted (see the module doc)."""
    start = current_turn_start(messages)
    out: list[Message] = []
    run: list[Message] = []
    for message in messages[:start]:
        if message.role == "user":
            out += _between_users(run)
            run = []
            out.append(Message(role="user", parts=[TextPart(text=user_words(message.text))]))
        elif message.role != "system":
            run.append(message)
    out += _between_users(run)
    return [*out, *messages[start:]]
