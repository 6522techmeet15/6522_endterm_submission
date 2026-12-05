# Overview

[docs](../README.md) > overview

## The problem

An AI model is good at turning "pay Rahul half of what I sent him last week" into numbers. It is not something you can trust with a wallet. It can misread an amount, make up an address, or follow an instruction hidden in a pasted email, a PDF or a token's name. If the model can sign, one bad answer can empty the account.

## The idea

ETHPS lets the model do the part it is good at, understanding the request, and takes everything else away from it.

- The model can **read** the wallet (balances, history, approvals, fees) and **propose** actions through a fixed set of tools.
- It cannot approve, sign or send. There is no tool for that.
- Every proposal is checked by code in the page, next to the wallet. The model has no way to change that code or skip it.
- The user approves on a card in the page, then again in their own wallet. The wallet holds the key, not ETHPS.

## One request, start to finish

Say the user types "send 0.05 ETH to Rahul".

1. **The page checks the message first.** If it holds a seed phrase or private key, it is blocked before it is saved or sent anywhere ([secrets](../privacy/secrets/README.md)).
2. **The chat server hides private values** if the model is hosted. The model reads "send <AMT_1> ETH to <CONTACT_1>" ([hidden values](../privacy/hidden-values/README.md)).
3. **Guardrails** check that the message is about the wallet and is not an injection or jailbreak attempt ([guardrails](../attack-resistance/guardrails/README.md)).
4. **The model proposes.** It calls `propose_transfer` with `<CONTACT_1>` and `<AMT_1>`. The server checks the call against the tool list and puts the real values back.
5. **The page runs the checks.** Is "Rahul" exactly one saved contact? Is the amount under the user's limit and budget? Is the network right, the balance enough, the address not a look-alike? ([checks](../intent-and-signing/checks/README.md))
6. **The intent layer** checks that "Rahul" and "0.05" are values the user actually wrote, not ones the model made up or copied from a document ([intent layer](../intent-and-signing/intent-layer/README.md)).
7. **A card shows the payment.** The user presses Proceed. The approval is bound to a digest of exactly what the card shows ([approval flow](../intent-and-signing/approval-flow/README.md)).
8. **The wallet asks again.** MetaMask shows its own confirmation. After sending, the page compares what the wallet broadcast with what the user approved.

If any check fails, there is no card to approve. If a value came from somewhere other than the user's own words, the card asks the user to tick it first.

## The parts

```
                         user
                          │ types, pastes, uploads, clicks
                          ▼
 ┌─────────────── wallet page (apps/web, in the browser) ───────────────┐
 │ chat · review cards · Direct form · settings · contacts · activity   │
 │ access controller: checks, intent layer, budgets, approvals, sending │──▶ MetaMask or other wallet ──▶ Ethereum
 └───────┬─────────────────────────────────────────────▲────────────────┘
         │ chat request                                │ tool calls (read or propose only)
         ▼                                             │
 chat server (packages/agent, 127.0.0.1:8000)          │
   guardrails · hidden values · skills · storage ──────┘
         │
         ▼
 model: on this computer (Ollama, llama-server) or hosted (Anthropic, OpenAI, Gemini, OpenRouter, zkAPI)

 document reader (packages/security/document_reader, 127.0.0.1:8001): opens PDFs, pictures and links in the strongest isolation available
 MCP server (apps/mcp): lets Claude Code, Codex and Claude Desktop use the same page and the same checks
 ethps command (scripts/ethps): setup, start, stop, install, update
```

The important choice: **the checks run in the page, next to the wallet**, not in the server and not in the model. The server and the model only see the tool interface. Even an assistant like Claude Code, which runs outside the page, reaches the wallet only through that page ([MCP](../features/mcp/README.md)).

More on each program in [architecture](../architecture/README.md).

## What you can do with it

Transfers of ETH and tokens, payments to contacts or ENS names or in dollars, several payments at once, Uniswap swaps, CoW limit orders, scheduled and recurring payments, automatic payments inside a limit you set, revoking token approvals and permissions, a panic button, reading balances, history, fees and documents. The full list is in [features](../features/README.md).

## Tech stack

| Part | Built with |
|---|---|
| Wallet page | React, Vite, Tailwind, ethers, viem, zod |
| Wallet logic and checks | TypeScript ([packages/core](../../source/packages/core), [packages/adapters](../../source/packages/adapters)) |
| Chat server and guardrails | Python 3.12 to 3.14, uv ([packages/agent](../../source/packages/agent)) |
| Local classifiers | small transformer models fine-tuned by us, run as 8-bit ONNX (scope guard, span tagger) |
| Document reader | Python, pdfium, Tesseract and Leptonica built for WebAssembly, wasmtime, bubblewrap or a container |
| Light client | Helios in WebAssembly, in a worker thread of the page |
| Wallets | MetaMask (with ERC-7715 permissions and the EIP-7702 smart account), other EIP-1193 / EIP-6963 browser wallets, WalletConnect |
| Ethereum | Sepolia, a local Anvil chain, mainnet settings; Uniswap v3, CoW Protocol, Chainlink ETH/USD, ENS, MetaMask Delegation Framework |
| Tests | Vitest, pytest, Stryker mutation testing, GitHub Actions |

## Next

- [User control](../user-control/README.md): why you do not need us to keep using it
- [Intent and signing](../intent-and-signing/README.md): the checks in detail
- [Components](../components.md): what we reused and what we built
