# Secrets

[docs](../../README.md) > [privacy](../README.md) > secrets

A seed phrase or private key should never be typed into a chat. People do it anyway, often because a scammer asked. ETHPS makes sure it goes nowhere.

## What is blocked

| Secret | How it is recognised |
|---|---|
| BIP-39 seed phrase | 12, 15, 18, 21 or 24 words from the BIP-39 list in a row that pass its checksum. Look-alike letters (Cyrillic "а" for "a") are turned into Latin first |
| Private key | 64 hex characters, with or without `0x`, also when split into groups by spaces, line breaks, `-`, `_` or `:` |
| Other keys | OpenAI, OpenRouter or Anthropic keys, GitHub tokens, AWS access keys, Google API keys, Slack tokens, Stripe keys, Hugging Face tokens, Groq keys, JSON web tokens, RPC URLs with a key, extended private keys (xprv), PEM private keys, wallet keystore files |

The rules live in one file, [detection-rules.json](../../../source/packages/contracts/detection/detection-rules.json), read by both the page ([secrets.ts](../../../source/packages/core/privacy/secrets.ts)) and the chat server ([secret_detection.py](../../../source/packages/agent/llm_guardrails/secret_detection.py)), so the two cannot drift apart.

A 64-hex value that a tool result reported as a transaction hash is public, not a key, so it is allowed. A hash the chain does not know is still treated as a possible key.

## Where it is checked

1. **In the page, first.** A message holding a secret is blocked whole. It is not saved, not sent to the chat server and not logged. The user sees what was found and why it was blocked.
2. **In the chat server**, as a second line: on every message, tool result and model output. A request with a secret stops before the model.
3. **In storage.** The chat store refuses any entry or title holding a key or seed phrase ([chats_db.py](../../../source/packages/agent/chats_db.py)).
4. **In documents.** A document with a seed phrase is caught by the document reader's own check.
5. **In the model's reply.** A reply that asks the user for a private key, seed phrase or password is withheld ([reply_checks.py](../../../source/packages/agent/llm_guardrails/reply_checks.py)).

The assistant's fixed rules also tell it never to ask for, repeat or store a secret, and to say that anyone asking for one is a scammer ([security.md](../../../source/packages/agent/sub_agents/wallet_assistant/skills/security.md)).

## ETHPS's own secrets

The tokens the local servers use (`CHAT_TOKEN`, `READER_TOKEN`, `DOCUMENT_STORE_TOKEN`) and any API keys live only in `.env`, which is never committed. The settings loaders refuse a value that looks like a key in `ethps.toml`. The debug network log removes `Authorization`, API key headers, cookies and key-like URL parameters before it shows a request. In the development repository a gitleaks scan runs after every push to `dev` and `main`, and over the whole history when run by hand (a `secret-scan.yml` workflow, not included in this submission).

Back to [privacy](../README.md).
