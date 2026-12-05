# Guardrails

[docs](../../README.md) > [attack-resistance](../README.md) > guardrails

The guardrails sit around the model in the chat server ([llm_guardrails](../../../source/packages/agent/llm_guardrails)). Input guardrails run before the model sees a message. Output guardrails run on what the model wrote. A blocked step drops the model's tool calls and shows the user a short reason.

| Guardrail | When | Page |
|---|---|---|
| Secret detection | input and output | [privacy/secrets](../../privacy/secrets/README.md) |
| Injection and jailbreak phrases in the user's message | input | [user-messages](user-messages/README.md) |
| Injection in tool results, and data markers | input | [outside-content](outside-content/README.md) |
| Scope classifier, no code in answers | input and output | [scope](scope/README.md) |
| Questions about the app's internals | input and output | [internals](internals/README.md) |
| Tool allow-list, argument schema, rate and kind limits | output | [tool-calls](tool-calls/README.md) |
| Prompt leaks, jailbreak replies, unseen addresses, key requests, phishing links | output | [replies](replies/README.md) |

The chat assistant's set is built in [defaults.py](../../../source/packages/agent/llm_guardrails/defaults.py).

## What they are not

They are not the boundary that protects money. Most of them match known patterns, and the code says so in its own comments. A reworded attack can pass them. What protects the wallet is in [intent-and-signing](../../intent-and-signing/README.md). The guardrails are there so that an attack that would fail anyway is stopped early, and so that attacks on privacy (which no later check can undo) have more than one wall.

All text is cleaned before matching: look-alike letters become Latin, invisible characters are removed, so "ѕеnd" in Cyrillic or a phrase split by zero-width spaces reads as it looks ([hygiene.py](../../../source/packages/agent/llm_guardrails/hygiene.py)).

Back to [attack-resistance](../README.md).
