"""The model's copy of the chat's documents: their text reaches the model only in read_document
results, in a <pdf> tag, and only in the turn that reads them.

- A user message carries a tag per attached document or link: ``<document id="…" name="…"/>`` or
  ``<link id="…" url="…"/>`` (the page escapes anything typed that looks like one). Only the id is
  trusted; text and verdict come from general.db, for this chat only. For the latest user message the
  server adds a read_document call and its result with the text right after it (after the user's answer
  when the server asked about a saved contact's name first, span_reader/redaction.py); earlier user
  messages keep their tags and get a line saying how to read the document again.
- When the model calls read_document itself, the page runs it and gets only the document's payment
  values (documents_db.read_for_page), never its text; for the model, the server replaces each such
  result of the current turn (the messages after the user's latest one) with the stored text alone.

The model gets only the text: it holds everything the document says, and the page keeps the payment
values for its own checks. That the text is untrusted is said once, in the system prompt.
"""

from __future__ import annotations

import json
import re

import documents_db
from agent_core.messages import Message, TextPart, ToolCallPart, ToolResultPart

READ_DOCUMENT = "read_document"
UNAVAILABLE_NOTE = "The document's text is not available (unknown, rejected or not confirmed)."
#: The start of a tag of ours or of an untrusted-data marker in typed or pasted text. The page's
#: escapeTags (apps/web/src/features/sessions/lib/entries.ts) uses the same rule
#: (tests/shared/escape-tags.json keeps the two in step).
_TAG_START = re.compile(
    r"<+(?=[ \t\n\r\f\v]*/?[ \t\n\r\f\v]*(?:document|link|pasted|choice|pdf)(?![A-Za-z0-9_])"
    r"|[ \t\n\r\f\v]*(?:end_)?untrusted_data)",
    re.IGNORECASE | re.ASCII,
)
#: A tag the page writes (sessions/lib/entries.ts buildUserText): the id is a reader id. Attribute values
#: never hold a raw quote.
_TAG = re.compile(r'<(?:document id="([0-9a-f]{32})" name|link id="([0-9a-f]{32})" url)="[^"]*"/>')
#: Added once under each tag of an earlier message: its text is not sent again by itself.
NOT_INCLUDED = '(Content not included. Call read_document with documentId "{id}" to read it.)'

def escape_tags(text: str) -> str:
    """Typed or pasted text that cannot open or close a tag of ours: each such `<` becomes `‹`."""
    return _TAG_START.sub(lambda m: "‹" * len(m.group()), text)


def _current_turn_start(messages: list[Message]) -> int:
    for index in range(len(messages) - 1, -1, -1):
        if messages[index].role == "user":
            return index + 1
    return 0


def _document_id(arguments: str) -> str | None:
    try:
        args = json.loads(arguments)
    except ValueError:
        return None
    doc_id = args.get("documentId") if isinstance(args, dict) else None
    return doc_id if isinstance(doc_id, str) else None


def with_document_text(messages: list[Message], chat_id: str | None) -> list[Message]:
    """``messages`` with this turn's successful read_document results replaced by the stored text of
    documents of this chat (``chat_id``); a document of another chat gets UNAVAILABLE_NOTE."""
    start = _current_turn_start(messages)
    calls: dict[str, str] = {}
    for message in messages[start:]:
        for part in message.parts:
            if isinstance(part, ToolCallPart) and part.name == READ_DOCUMENT:
                doc_id = _document_id(part.arguments)
                if doc_id is not None:
                    calls[part.id] = doc_id
    if not calls:
        return messages
    out = list(messages)
    for index in range(start, len(out)):
        message = out[index]
        if message.role != "tool" or not any(
            isinstance(p, ToolResultPart) and p.tool_call_id in calls and not p.is_error for p in message.parts
        ):
            continue
        parts = []
        for part in message.parts:
            if isinstance(part, ToolResultPart) and part.tool_call_id in calls and not part.is_error:
                text = documents_db.text_for_model(calls[part.tool_call_id], chat_id) if _succeeded(part.content) else None
                if text is not None:
                    part = part.model_copy(update={"content": text})
                elif _succeeded(part.content):
                    part = part.model_copy(update={"content": UNAVAILABLE_NOTE})
            parts.append(part)
        out[index] = message.model_copy(update={"parts": parts})
    return out


def _succeeded(content: str) -> bool:
    """The page's tool envelope ({"ok": true, "result": ...}) or a bare result object."""
    try:
        value = json.loads(content)
    except ValueError:
        return False
    return isinstance(value, dict) and value.get("ok", True) is True


def _tagged_ids(text: str) -> list[str]:
    return list(dict.fromkeys(m.group(1) or m.group(2) for m in _TAG.finditer(text)))


def _read_results(ids: list[str], chat_id: str | None) -> list[Message]:
    """The read_document calls for the latest message's tags, and their results: each document's text."""
    calls, results = [], []
    for n, tagged in enumerate(ids, start=1):
        call_id = f"tagged-document-{n}"
        calls.append(ToolCallPart(id=call_id, name=READ_DOCUMENT, arguments=json.dumps({"documentId": tagged})))
        text = documents_db.text_for_model(tagged, chat_id) if chat_id else None
        if text is None:
            content = json.dumps({"ok": False, "error": {"code": "DOCUMENT_UNAVAILABLE", "message": UNAVAILABLE_NOTE}})
        else:
            content = text
        results.append(ToolResultPart(tool_call_id=call_id, content=content, is_error=text is None))
    return [Message(role="assistant", parts=calls), Message(role="tool", parts=results)]


def with_tagged_documents(messages: list[Message], chat_id: str | None) -> list[Message]:
    """``messages`` with the tagged documents of the latest request read right after its last message, and a line
    under each tag of earlier user messages saying how to read that document again. The latest request is the
    latest user message and the user messages right before it, with no model turn between: answers to the page's
    questions (a saved name, an amount written two ways) come after the message they answer, which no model has read
    yet, so its documents are still read, after the answers."""
    users = [i for i, m in enumerate(messages) if m.role == "user"]
    latest = users[-1] if users else -1
    first = latest
    while first > 0 and messages[first - 1].role == "user":
        first -= 1
    out: list[Message] = []
    ids: list[str] = []
    for index, message in enumerate(messages):
        tagged = _tagged_ids(message.text) if message.role == "user" else []
        if tagged and not first <= index <= latest:
            notes = "\n".join(NOT_INCLUDED.format(id=i) for i in tagged)
            out.append(message.model_copy(update={"parts": [TextPart(text=f"{message.text}\n{notes}")]}))
            continue
        out.append(message)
        ids += [i for i in tagged if i not in ids]
        if index == latest and ids:
            out += _read_results(ids, chat_id)
    return out
