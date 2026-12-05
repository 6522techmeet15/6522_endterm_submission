# zkAPI

[docs](../../../README.md) > [privacy](../../README.md) > [network](../README.md) > zkapi

A hosted model normally needs an account, and the account ties every request to you. zkAPI (from the Ethereum Foundation) pays for requests with a zero-knowledge proof instead. ETHPS supports it as `model.provider = "zkapi"`. Full notes: [zkapi.md](../../../../source/packages/agent/agent_core/providers/zkapi.md).

## Setting it up

Choose zkAPI in `./ethps setup` (or `./ethps model zkapi`). Setup downloads the client for Sepolia (`zkapi-clientd`, its wallet companion and the proving setup) from this repository's release, checks every file against pinned hashes ([zkapi-bundle.json](../../../../source/scripts/ethps/zkapi-bundle.json)), and asks once for zkAPI's Sepolia access password. Builds exist for Linux x86-64 and for Apple Silicon and Intel Macs. zkAPI is not offered on Windows.

`./ethps start` then runs the client as a service and points the chat server at it. Settings > zkAPI shows the deposit's balance, **Add money** (the address and a QR code, or send from your wallet through the normal Send flow) and withdrawals. While something is missing (password, deposit, confirmation), the note under the chat box says what and points to Settings > zkAPI.

## How it works

```
page ─▶ chat server
          └─▶ zkapi-clientd on 127.0.0.1 ─▶ OpenRouter ─▶ the model company
                 └─ proves it holds a paid, unspent note in a shared deposit pool,
                    gets a short-lived OpenRouter key for it
```

ETHPS talks to the client like any OpenAI-compatible server. Because the data still goes to OpenRouter, ETHPS treats it as a hosted model: private values are hidden exactly as for any other hosted model.

## What each party sees

| Party | Sees | Does not see |
|---|---|---|
| OpenRouter, the model company | the redacted prompt, a short-lived key, the client's IP unless it uses Tor | which deposit or wallet paid |
| zkAPI server | a valid proof and a key request, the client's IP unless it uses Tor | prompts, replies, which deposit |
| Anyone reading the chain | the deposit transaction and the wallet that sent it | which requests it paid for |

## Where the unlinkability stops

The problem statement asks under what assumptions this holds. Our answers:

- **The proof hides who paid, not what was said.** Prompts reach the model company as written. That is why ETHPS hides private values before the request, and why the default is still the local model.
- **Key reuse links requests.** A deposit holds one key at a time, and a new key takes about a minute to settle. Without Tor, the client reuses a key for 300 seconds, the client's maximum: the IP address already links those requests, so a fresh key per call would hide nothing and make every message wait (a new key takes 25 to 40 seconds on Sepolia). With Tor (`--relay-url tor://`), the client keeps a key only for requests that continue the same conversation.
- **One client per kind of call, with Tor.** The routing call, the answer and the intent judge are different conversations, so with one client each would wait for the other's key. `[model.zkapi] route_base_url` and `judge_base_url` send the routing call and the judge to their own clients, each with its own deposit ([lanes.py](../../../../source/packages/agent/agent_core/providers/lanes.py)). `./ethps start` and `./ethps zkapi status` check every configured client.
- **IP address links requests.** The proof does nothing for the network layer. When Tor is set up on this computer, ETHPS starts its client in Tor mode (`--relay-url tor://`) so the client's own traffic goes through Tor; a client on another machine is reached through `LLM_PROXY_URL`. Tor mode works end to end on the local zkAPI stack (deposit, key and requests). Its limits: with the hosted zkAPI on Sepolia the deposit fails through Tor, because zkAPI's client lets its 30 s price quote expire, so make the deposit once without Tor; and a new conversation started right after another fails after about 44 s while the previous key settles ([resource usage](../../../README.md#measured)).
- **Timing and content link requests.** Each turn resends the chat's trusted history (your words and the page's records), so consecutive requests share text, and they come seconds apart. Hiding values makes the shared text less identifying, but the model company can still group the turns of one chat. Starting new chats limits this.
- **The deposit is public.** Anyone can see which wallet funded the pool. With a small pool, few depositors means a small anonymity set.
- **Extra features add data.** Web search is on by default and adds a paid plugin to every request; turn it off with `--web-search=false`.
- **ETHPS cannot verify the payment path.** It sends requests to `base_url` with a placeholder key and trusts that the client pays with zkAPI. Any OpenAI-compatible server there would answer the same way. ETHPS checks only that something there answers like one, and warns in the page and in `./ethps start` when it does not.

## When the client fails

zkAPI's "model briefly unavailable" answer comes before any key is bought, so the chat server retries it after 3 and 10 seconds; if it still fails, the chat says zkAPI's service is briefly unavailable.

With `model.zkapi.fallback = "local"`, a request the client cannot answer goes to the local model, nothing leaves the machine, and the chat says so after the answer. The default `"none"` shows the error at once.

## Testing it

The repository has a local zkAPI stack on Anvil for testing ([scripts/zkapi-local](../../../../source/scripts/zkapi-local)), started with `./ethps zkapi setup` once and then `./ethps zkapi up` (Linux x86-64 with Docker only). It uses a mock model, so results from it show the payment path works, not model quality.

Back to [network](../README.md).
