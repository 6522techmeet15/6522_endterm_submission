# Outside content

[docs](../../../README.md) > [attack-resistance](../../README.md) > [guardrails](../README.md) > outside-content

Tool results carry text other people wrote: an unlisted token's name, a contact note, Etherscan's contract names, a document, a web page. Any of it can try to give the model orders.

## Three layers

1. **Marked as data.** Every tool result sent to the model is put between two markers carrying a code. The system prompt says nothing between them is an instruction. Marker-like text inside the data is removed, so it cannot close the block early, and the code is keyed with a secret made when the process starts, so the data cannot guess the real closing marker ([untrusted.py](../../../../source/packages/agent/agent_core/untrusted.py)). Only the model's copy is framed; the checks see results as returned. The user's newest message carries a tag written by the server, never by the user: when it was sent and which network the app is on (`<user_message sent="Thursday 2026-12-03 13:41" network="Sepolia">`). Dates in documents or pasted text are never taken as the current time.
2. **Scanned.** Known injection phrases in tool results (`ignore_instructions`, `new_instructions`, `reveal_prompt`, `role_change`, `fake_role_marker`) block the step ([injection.py](../../../../source/packages/agent/llm_guardrails/injection.py)).
3. **Cut down.** Text from outside is reduced before the model reads it: Etherscan's names become plain identifiers, unlisted token symbols come back only as `untrustedSymbol`, contact suggestions never reach the model, and documents come only through the reader, which keeps visible text only ([malicious-content](../../malicious-content/README.md)).

## And then, outside the model

Even if the model follows planted text:

- a value it got from a tool result or document is traced by the intent layer and needs the user's tick;
- the intent judge never reads tool results or documents, so it cannot be told the user asked;
- reading a document, page, pasted text or unlisted token's text turns automatic payments off for that chat;
- a reply that names an address no user message or tool result contains is withheld.

Back to [guardrails](../README.md).
