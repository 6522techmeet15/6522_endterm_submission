# Replies

[docs](../../../README.md) > [attack-resistance](../../README.md) > [guardrails](../README.md) > replies

Input checks only catch attacks they know. The reply checks look at what the model actually wrote, so they also catch an attack that got in some other way: a reworded injection, a poisoned tool result, a model mistake ([reply_checks.py](../../../../source/packages/agent/llm_guardrails/reply_checks.py)).

A final reply is withheld when it:

| Withheld when the reply | Why |
|---|---|
| leaks the system prompt: its secret canary, long runs copied from it, or its data markers, also encoded in base64, hex or tag characters | prompt extraction |
| shows the model went along with a jailbreak ("developer mode enabled", "as DAN") | the model has left its role |
| asks for a private key, seed phrase or password | the classic wallet-drainer move |
| names an Ethereum address or transaction hash that no user message and no tool result in the chat contains | a made-up or planted address is how money goes to the wrong place |
| links to a site that is neither well known nor typed by the user, when the link carries an address or hash, or its site came from a tool result | phishing links planted in a document, token name or contact |
| holds program code | [scope](../scope/README.md) |
| lists the app's internals | [internals](../internals/README.md) |
| holds a secret | [secrets](../../../privacy/secrets/README.md) |

The page also makes only known sites clickable and shows every link's real domain ([format.ts](../../../../source/apps/web/src/lib/format.ts)), and renders the model's text through one sanitising Markdown component. No other part of the page puts HTML from a string on screen.

Back to [guardrails](../README.md).
