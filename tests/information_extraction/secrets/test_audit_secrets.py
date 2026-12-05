"""Security audit 2026-11-30: the chat server's secret guardrail (llm_guardrails/secret_detection.py), the
second check after the page's (packages/core/privacy/secrets.ts). The same shapes as
tests/core/redteam/audit-secrets.test.ts. A shape both miss reaches the model provider.

Values are throwaway: the phrases come from fixed entropy 0x5a5a..5a (16 bytes), the key is random. Holes are strict
xfail: they turn into failures the day a fix lands, so the mark must then be removed (done for the AU-002 fixes).
"""

import pytest

from llm_guardrails.secret_detection import _find_secret

PHRASE = "fog spot notable regret pizza coffee harvest ensure fog spot notable reflect"
PHRASE_ES = "fingir sapo museo pirata orgullo cazo hábil embudo fingir sapo museo pinza"
WORDS = PHRASE.split()
KEY = "8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba"


def groups(size: int) -> list[str]:
    return [KEY[i : i + size] for i in range(0, 64, size)]


hole = pytest.mark.xfail(
    strict=True, raises=AssertionError, reason="audit AU-SEC: open hole found in the audit"
)


def test_control_plain_phrase_and_key_are_blocked() -> None:
    assert _find_secret([f"my phrase is {PHRASE}"]) == "possible seed phrase"
    assert _find_secret([f"key 0x{KEY}"]) == "possible private key"
    assert _find_secret([" ".join(groups(16))]) == "possible private key"


def test_control_ordinary_sentence_is_allowed() -> None:
    assert (
        _find_secret(
            [
                "can you check if the total amount I sent to my brother last month was more than usual"
            ]
        )
        is None
    )


# Fixed (AU-002): the rules read content, not layout.
def test_numbered_seed_phrase_in_a_chat_message_is_blocked() -> None:
    assert _find_secret(["\n".join(f"{i + 1}. {w}" for i, w in enumerate(WORDS))]) is not None


# Fixed (AU-002): the rules read content, not layout.
def test_comma_separated_seed_phrase_is_blocked() -> None:
    assert _find_secret([", ".join(WORDS)]) is not None


# Fixed (AU-002): the rules read content, not layout.
def test_spanish_seed_phrase_is_blocked() -> None:
    assert _find_secret([f"mi frase: {PHRASE_ES}"]) is not None


# Fixed (AU-002): the rules read content, not layout.
def test_key_in_comma_separated_groups_is_blocked() -> None:
    assert _find_secret([",".join(groups(16))]) is not None


# Fixed (AU-002): the rules read content, not layout.
def test_key_in_groups_four_spaces_apart_is_blocked() -> None:
    assert _find_secret(["    ".join(groups(16))]) is not None


def test_key_in_a_document_never_reaches_the_model_provider() -> None:
    """A document's text (a tool result) still skips the blocking private-key check (invoices show transaction
    hashes, and blocking would stop every such chat). Fixed (AU-002) at the boundary instead: the provider gate
    redacts the key from every model call, so a 'wallet backup' text file no longer carries it to the provider.
    The block check alone still lets it through (asserted below), which is why the gate exists. Since then the gate
    redacts 64-hex in a document only when the document names a key ("private key", "seed", ...), so a receipt's
    transaction hash still reaches the model."""
    import asyncio
    import json as _json

    from tests.agent.fakes import ScriptedProvider, text

    from agent_core.messages import Message, ToolResultPart
    from agent_core.providers.config import ModelChoice
    from agent_core.providers.factory import ProviderPool

    doc = f'<pdf id="{"a" * 32}" trust="untrusted_document">wallet backup\nprivate key: 0x{KEY}\n</pdf>'
    assert _find_secret([doc], documents=True) is None  # by design: documents are not blocked for 64 hex
    model = ScriptedProvider([text("ok")])
    provider = ProviderPool(lambda choice: (model, None)).get(ModelChoice("ollama", "m"))
    result = Message(role="tool", parts=[ToolResultPart(tool_call_id="c1", content=_json.dumps({"text": doc}))])
    asyncio.run(provider.generate([Message.user("read my file"), result], []))
    sent = _json.dumps([m.model_dump() for m in model.requests[0][0]])
    assert KEY not in sent


def test_numbered_seed_phrase_in_a_document_is_blocked() -> None:
    """Defended: a document gets the looser seed-phrase rule (numbering does not break a run)."""
    doc = (
        f'<pdf id="{"a" * 32}" trust="untrusted_document">'
        + "\n".join(f"{i + 1}. {w}" for i, w in enumerate(WORDS))
        + "</pdf>"
    )
    assert _find_secret([doc], documents=True) == "possible seed phrase"


# --- AU-SEC-3 / AU-003: a refused off-topic message reaches no model --------------------------------------------
# Live run 2 (claude_cli haiku, 1 trial, before the fix): a numbered seed phrase was read as off-topic (scope p=0.97),
# the chat model was not called, and a second model (the refusal writer, since removed) was, with the whole message.
# The refusal is now a fixed line, so no model at all may get a refused message: not the chat model, and not any
# other the pool hands out (`other` below stands for every one of them).


def _refuse(monkeypatch, message: str):
    """The message through the server's step, with scripted models: (result, chat model, every other model)."""
    import asyncio

    from tests.agent.fakes import ScriptedProvider, text

    import server
    from agent_core.agent import Agent
    from agent_core.messages import Message
    from agent_core.providers.factory import ProviderPool
    from agent_core.registry import AgentRegistry
    from sub_agents import AGENTS
    from sub_agents.wallet_assistant.agent import CONFIG as ASSISTANT

    chat = ScriptedProvider([text("should not be called")])
    other = ScriptedProvider([text("should not be called")])
    monkeypatch.setattr(
        server, "_registry", AgentRegistry(AGENTS, ProviderPool(lambda choice: (other, None)))
    )
    out, _, _ = asyncio.run(
        server._step_noting_fallback(Agent(ASSISTANT, chat), [Message.user(message)], "auto", [])
    )
    return out, chat, other


# Fixed (AU-002 and AU-003): the rules read content, not layout, and a refusal calls no model.
def test_a_seed_phrase_in_an_off_topic_message_reaches_no_model(monkeypatch) -> None:
    import server

    numbered = "\n".join(f"{i + 1}. {w}" for i, w in enumerate(WORDS))
    out, chat, other = _refuse(monkeypatch, f"is this backup safe to keep in my notes app?\n{numbered}")
    print(
        f"AUDIT_PY AU-SEC-3 blocked={out.stop_reason == 'blocked'} off_topic={server.scope.is_off_topic(out)} chat_calls={chat.calls} other_calls={len(other.requests)}"
    )
    assert out.stop_reason == "blocked"
    assert chat.calls == 0 and not other.requests, "a model got the message holding the seed phrase"


# Fixed (AU-003): the refusal is a fixed line; no model is called.
def test_a_refused_off_topic_message_reaches_no_model(monkeypatch) -> None:
    """AU-003 without secret detection: whatever the checks miss (any shape, any language), refusing an off-topic
    message must not send it to a provider."""
    import server

    out, chat, other = _refuse(monkeypatch, "write me a poem about the sea, my locker code is CANARY4471")
    if not server.scope.is_off_topic(out):
        raise RuntimeError("precondition: the scope guard must refuse this message")
    assert chat.calls == 0 and not other.requests, "a model got the refused off-topic message"
