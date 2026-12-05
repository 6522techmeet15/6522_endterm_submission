# Chat server

[docs](../../README.md) > [architecture](../README.md) > chat-server

A Python HTTP server on 127.0.0.1:8000 ([server.py](../../../source/packages/agent/server.py)), started with `pnpm chat:server` or `./ethps start`.

## What it does

| Part | Folder |
|---|---|
| Agent loop: routing call, answer call, tool rounds (and which tools each call is offered, see [understanding requests](../../intent-and-signing/understanding-requests/README.md)), guardrails around every step | [agent_core](../../../source/packages/agent/agent_core) |
| The wallet assistant: skills and fixed rules | [sub_agents/wallet_assistant](../../../source/packages/agent/sub_agents/wallet_assistant) |
| Model providers: Ollama, llama-server, Anthropic, OpenAI, Gemini, OpenRouter, zkAPI, Claude CLI; the proxy route; the local fallback | [agent_core/providers](../../../source/packages/agent/agent_core/providers) |
| Guardrails, and the gate that redacts secrets from every model call | [llm_guardrails](../../../source/packages/agent/llm_guardrails), [secret_gate.py](../../../source/packages/agent/llm_guardrails/secret_gate.py) |
| Only trusted history between turns: your words, the page's records, the assistant's questions | [trusted_history.py](../../../source/packages/agent/trusted_history.py) |
| The model picker: local models found on this computer, hosted routes, API keys, each chat's model | [model_picker.py](../../../source/packages/agent/model_picker.py) |
| The session key for automatic payments, kept in a `0600` file and used only to sign what the page asks | [session_keys.py](../../../source/packages/agent/session_keys.py) |
| Hidden values: span reader, labels, redaction | [span_reader](../../../source/packages/agent/span_reader) |
| Intent judge | [intent_judge.py](../../../source/packages/agent/intent_judge.py) |
| Storage in `general.db`: chats, contacts, documents, activity, private words, page state | `*_db.py` |
| Request checks, rate limits, relays for chain reads, the light client and Etherscan | [server_common](../../../source/packages/agent/server_common) |

## Routes, in short

`/chat` and `/judge` (model calls), `/models` (the picker and API keys), `/session-keys` (create, sign, remove), `/contacts`, `/chats`, `/state`, `/private-words`, `/documents`, `/activity` (storage), `/rpc` and `/light/…` (chain relays), `/explorer` (Etherscan), `/health`, and `/debug/…` and `/turns` in debug mode. Every route runs the Host, Origin and token checks.

## What it does not do

It does not run the wallet tools: their declarations come from [agent-tools.json](../../../source/packages/contracts/tools/agent-tools.json) and the page executes them. It holds no key to your account and cannot sign from it; the only key it holds is the optional session key, and the session key's private key is never returned or logged. Its logs hold names and outcomes, never user text, values or keys.

Back to [architecture](../README.md).
