# Components

[docs](README.md) > components

What we reused, what we built, and for each part: what it can see and whether it can sign.

The short version: **only the user's wallet can sign**, and it signs only after the user confirms on the wallet's own screen. The one exception is the optional session key, for automatic payments and for ETH scheduled or recurring payments inside a spend limit, which can only spend inside a permission the user signed (see the last table). No part run by our team exists in the flow: there is no ETHPS server on the internet.

## What we built

Everything here is ours and runs on the user's computer.

| Component | What it does | Sees | Can sign? |
|---|---|---|---|
| Access controller ([packages/core/controller](../source/packages/core/controller)) | Holds every proposal, runs every check, records the user's approval, asks the wallet to send, compares what was broadcast | proposals, wallet state from the user's node, the user's settings | No. It asks the wallet; the wallet asks the user |
| Deterministic checks ([packages/core/validation](../source/packages/core/validation)) | 65 named checks: address, contact, look-alikes, limits, budgets, balance, network, token list, swap price | the proposal and chain state | No |
| Intent layer ([packages/core/intent](../source/packages/core/intent)) | Traces every proposed value to where it came from: the user's words, a contact, a tool result, a document. Asks the intent judge (one model call) whether the user meant this payment now | the user's messages, tool results | No |
| Wallet page ([apps/web](../source/apps/web)) | Chat, review cards, Direct form, settings, contacts, activity, automations | everything the user sees | No. Only the page's own Proceed button, which no tool can reach, moves a card on |
| Tool registry ([packages/core/tools](../source/packages/core/tools), [agent-tools.json](../source/packages/contracts/tools/agent-tools.json)) | The 35 tools the model can call: reads, checks and proposals only | what each tool returns | No tool approves, signs or sends |
| Chat server ([packages/agent](../source/packages/agent)) | Talks to the model, runs the guardrails, hides private values, stores chats and contacts in a local SQLite file | the chat, the redacted prompt, tool calls and results | No. Wallet tools run in the page, not here |
| Guardrails ([packages/agent/llm_guardrails](../source/packages/agent/llm_guardrails)) | Secret detection, injection and jailbreak checks, scope check, internals and prompt-leak checks, tool call allow-list, reply checks | messages, tool results, the model's replies | No |
| Span reader ([packages/agent/span_reader](../source/packages/agent/span_reader)) | Finds names, amounts, addresses, times and personal details in a message and replaces them with placeholders before a hosted model reads it | the user's messages, on this computer only | No |
| Scope guard model ([training/scope_guard](../source/training/scope_guard)) | Classifier fine-tuned by us: is a message about the wallet or off-topic? | the user's message, on this computer only | No |
| Span tagger model ([training/span_tagger](../source/training/span_tagger)) | Token tagger fine-tuned by us for private values in wallet messages | the user's message, on this computer only | No |
| Document reader ([packages/security/document_reader](../source/packages/security/document_reader)) | Opens PDFs, pictures and links in the strongest isolation available (on Windows, and on macOS without Docker, PDFs open in a plain subprocess, which is not a sandbox), keeps only text a person can see, flags hidden instructions and scam links | the document or page | No |
| MCP server ([apps/mcp](../source/apps/mcp/server.ts)) | Lets Claude Code, Codex and Claude Desktop call the same tools through the same page | tool calls and results | No. It has no wallet logic |
| `ethps` command ([scripts/ethps](../source/scripts/ethps)) | Setup in the terminal or browser, start and stop, read-only install, updates from private releases, uninstall | local settings | No |
| Network relay and light client relay ([server_common](../source/packages/agent/server_common)) | Passes the page's own chain reads (and an already signed transaction) through the user's proxy | read requests, a signed transaction | No. It only forwards a transaction the wallet or session key already signed |

## What we reused

| Component | Used for | Sees | Can sign? |
|---|---|---|---|
| **MetaMask** (or another browser wallet, or a phone wallet through WalletConnect) | Holds the user's key, shows its own confirmation, signs and sends | the transaction it is asked to sign; MetaMask's own node and services see the user's address | **Yes, only after the user confirms in it** |
| MetaMask Delegation Framework, ERC-7715 permissions, EIP-7702 smart account ([@metamask/smart-accounts-kit](https://www.npmjs.com/package/@metamask/smart-accounts-kit)) | Scheduled, recurring and automatic payments with on-chain limits | the signed permission terms (public on chain when used) | The user signs a permission in MetaMask. The contracts enforce its limits |
| Ollama or llama-server, with `qwen3:8b` by default | The model, on the user's own computer | the redacted or full chat, only on this computer | No |
| Hosted models: Anthropic (Claude), OpenAI, Gemini, OpenRouter (optional) | The model, if the user chooses a hosted one instead of an open-source local one ([which model](README.md#which-model-it-runs-on)). The demo video used Claude | the chat with private values replaced by placeholders, the API key's account | No |
| zkAPI client `zkapi-clientd` (optional) | Pays OpenRouter with a zero-knowledge proof so the request is not tied to an account ([zkapi.md](../source/packages/agent/agent_core/providers/zkapi.md)) | the redacted prompt | No |
| Helios light client ([@a16z/helios](https://github.com/a16z/helios)) | Verifies chain data with proofs, as the second node for payment reads | read requests | No |
| Ethereum node: MetaMask's own, the user's `rpc_url`, or the network's public node | Chain reads, sending signed transactions | the user's address and reads | No |
| Uniswap v3 (QuoterV2, SwapRouter02) | Swaps and the on-chain price quote | the swap transaction (public) | No |
| CoW Protocol (settlement contract and order book API) | Limit orders | the signed order (public in CoW's order book) | No. The user signs the order in the wallet |
| Chainlink ETH/USD feed | Dollar amounts paid in ETH | nothing, it is read with `eth_call` | No |
| ENS registry | `.eth` names as recipients | nothing, it is read with `eth_call` | No |
| Etherscan API (optional, needs a key) | On-chain history and address profiles. Without it, history comes from the user's node | the address being looked up | No |
| Google Safe Browsing (optional, needs a key) | Reputation of a link the user typed | the typed URL and where it redirected | No |
| ScamSniffer public scam list | Blocking known crypto phishing sites | nothing; the whole list is downloaded, not single lookups | No |
| pdfium, Tesseract, Leptonica, Wuffs decoders, CPython for WASI, wasmtime | Drawing PDF pages, reading text from pixels, parsing web pages in a sandbox | the document or page, inside the sandbox | No |
| bubblewrap or Docker / Podman | Isolating the document worker | the document | No |
| Tor (optional) | Hiding the user's IP address from the model company, the chain node, Etherscan and websites | encrypted traffic | No |
| Base models `newmean-ai/pii-large`, `intfloat/multilingual-e5-small` and `jhu-clsp/ettin-encoder-32m` | Starting points for our span tagger, scope guard and the document reader's injection model | nothing at run time; we ship our fine-tuned 8-bit (6-bit for the injection model) copies | No |
| Foundry (Anvil), Node.js, pnpm, uv, Python | Local test chain, runtimes and package managers | nothing user-specific | No |

## Who can move money, and how far

| Signer | When | Bound by |
|---|---|---|
| The user's wallet (MetaMask etc.) | Every transfer, swap, approval, order and permission | The user's own confirmation on the wallet's screen, after the ETHPS card |
| Session key (optional, off by default) | Automatic payments the user turned on in Settings, and ETH scheduled or recurring payments inside a spend limit after the user approves their card | An on-chain permission the user signed in MetaMask: amount per period, recipient, end date, enforced by MetaMask's contracts. Plus ETHPS's own rules: contacts only, listed tokens only, values the user typed, at most 5 an hour by default, off for the rest of a chat once it reads a document, a web page or pasted text ([ongoing permissions](intent-and-signing/ongoing-permissions/README.md)) |
| Anyone holding a claim link | A scheduled or recurring payment that is due | The signed permission: the money only ever goes to the named recipient, and only the amount due |

No key is ever held by our team. The only key ETHPS itself holds is the optional session key, and it is not in the browser: the chat server on the user's computer creates it and keeps it in a file only the user's account can read (`0600`, in the user data folder). It is never returned to any caller, put in a response or logged. The page only learns its address, builds each automatic payment itself and asks the chat server to sign it ([session_keys.py](../source/packages/agent/session_keys.py), [server-session-key.ts](../source/packages/adapters/wallets/session/server-session-key.ts)).

Two honest limits. The key is not encrypted at rest, because automatic payments run unattended and nobody is there to type a password; it is protected like `.env`. And code running in the page's origin with the chat token can ask the server to sign. The bound on both is the on-chain permission the user signed: the DelegationManager refuses any payment outside its recipient, amount, period and end date ([security](attack-resistance/security/README.md)). Such code could also spend the little ETH the key holds for gas, since the server does not check what it signs; that ETH is all the key itself owns.

The user can turn a permission off for good at any time, on chain (`disableDelegation`), from the Settings list or by asking in the chat, after confirming in MetaMask ([ongoing permissions](intent-and-signing/ongoing-permissions/README.md)). From then on the session key cannot move any of the user's money.

Back to [docs](README.md).
