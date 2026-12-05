# Wallet page

[docs](../../README.md) > [architecture](../README.md) > wallet-page

The trusted part. It runs in your browser next to the wallet, and every check, card and approval lives here.

## Layers

| Layer | Folder | Role |
|---|---|---|
| UI | [apps/web/src](../../../source/apps/web/src) | React, Vite, Tailwind. One folder per feature (`chat`, `transfers`, `automations`, `limit-orders`, `direct`, `documents`, `settings`, `contacts`, `activity`, `wallet`, `model-picker`, `mcp-bridge`, `sessions`, `system`). Its own rules: [apps/web/README.md](../../../source/apps/web/README.md) |
| Access controller | [packages/core/controller](../../../source/packages/core/controller) | proposals, reviews, approvals, sending, budgets, the rejection pause, automatic payments. Two ports: the agent port (read, propose) and the page's own port (approve, send) |
| Validation | [packages/core/validation](../../../source/packages/core/validation) | the deterministic checks |
| Intent layer | [packages/core/intent](../../../source/packages/core/intent) | where each value came from; the judge's answer |
| Tools | [packages/core/tools](../../../source/packages/core/tools) | the registry behind the 35 tools; what the model sees of a result ([model-view.ts](../../../source/packages/core/tools/model-view.ts)) |
| Domain modules | [packages/core](../../../source/packages/core) | `swap`, `limit`, `automations`, `ens`, `pricing`, `fees`, `reads`, `tokens`, `transaction`, `authorization`, `permissions`, `privacy`, `audit` |
| Adapters | [packages/adapters](../../../source/packages/adapters) | wallets (EIP-1193, EIP-6963, MetaMask, WalletConnect, session key), chain RPC with the two-node check, CoW order book |

`packages/core` has no UI and no vendor code in its controller: wallets and chains come in through adapters, so the same checks run whatever wallet signs.

## What it talks to

The chat server, the document reader and the control server on 127.0.0.1; the wallet; CoW's order book; WalletConnect's relay if set up. Nothing else: the Content Security Policy refuses any other address.

## Why the checks are here and not in a server

A server that can approve is a server that can be tricked into approving. The page is where you see the card and where the wallet is, so it is the one place where "what you saw" and "what is signed" can be bound together.

Back to [architecture](../README.md).
