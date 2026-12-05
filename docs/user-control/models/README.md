# Models

[docs](../../README.md) > [user-control](../README.md) > models

ETHPS works with a model on your own computer or a hosted one, and each chat can use a different model. Whatever the model, it only reads the wallet and proposes. It never approves, signs or sends ([intent and signing](../../intent-and-signing/README.md)).

## The choices

| Provider (`[model] provider`) | Where it runs | What leaves the computer | Default model |
|---|---|---|---|
| `ollama` (default) | On this computer, through Ollama or llama-server (`[model.local]`) | Nothing | `qwen3:8b` |
| `anthropic` | Anthropic's API | The chat with private values replaced by placeholders | `claude-haiku-5-5` |
| `openai` | OpenAI's API | The same | `gpt-6-luna` |
| `gemini` | Google's API | The same | `gemini-flash-lite-latest` |
| `openrouter` | OpenRouter | The same | none: you name one, e.g. `openai/gpt-4o-mini` |
| `zkapi` | OpenRouter, paid through the zkAPI client on this computer | The same, and the request is not tied to an account ([zkAPI](../../privacy/network/zkapi/README.md)) | an OpenRouter id |
| `claude_cli` | The Claude Code command on this computer | The same as Anthropic. For developer testing only, never for demos | `haiku` |

Defaults are in [ethps.toml](../../../source/ethps.toml) `[model]` and [providers/config.py](../../../source/packages/agent/agent_core/providers/config.py). Hosted providers are for test data only: data leaves the machine.

## Hosted models see placeholders, not your values

Before a hosted model reads a chat, the chat server replaces names, amounts, addresses, times, phone numbers, emails and words you marked private with placeholders such as `<AMT_1>`, and puts the real values back into the tool calls ([hidden values](../../privacy/hidden-values/README.md)). A local model reads the chat as you wrote it, since nothing leaves the computer.

## A model per chat

The model picker in the chat lists the models this computer can run and the hosted ones, and shows which hosted routes have a key ([model_picker.py](../../../source/packages/agent/model_picker.py)). Each chat keeps its own model. The page names it on every request, so every call of that turn, including the intent judge, uses it.

The masking follows the model: a chat that moves from a local model to a hosted one is read again with private values hidden, so what the local model read is never sent.

- **Local models already on this computer.** Setup and the picker find models you already have, in ETHPS's own models folder and in Ollama's and LM Studio's, so nothing is downloaded twice. They only read those folders and never write to another app's ([discovery.py](../../../source/packages/agent/agent_core/providers/local_models/discovery.py)).
- **API keys.** Each hosted route has its own key field. `POST /models/key` checks the key with that company first, then saves it in `.env` (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `LLM_API_KEY` for OpenRouter). Keys are never logged and never shown again.
- **Effort.** Anthropic, OpenAI and Claude CLI take an effort level (`low` by default). Gemini decides on its own.

## When the zkAPI client is down

`[model.zkapi] fallback` decides:

- `"none"` (default): the chat shows the error at once, so a client that is down is obvious.
- `"local"`: the local model answers instead. It has fewer features, nothing leaves the machine, and the chat says afterwards that the answer came from the local model ([fallback.py](../../../source/packages/agent/agent_core/providers/fallback.py)). It needs Ollama running.

## Changing the model

- In the page: the model picker in the chat, or Settings > System for the app-wide model.
- In a terminal: `./ethps model` shows or changes it, installs only what the new choice needs, and restarts a background instance.

Back to [user-control](../README.md).
