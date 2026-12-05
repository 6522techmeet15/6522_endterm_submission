# Architecture

[docs](../README.md) > architecture

Each program, what it talks to, what it may do, and where its code is. The one-request walkthrough is in [overview](../overview/README.md); who can see and sign what is in [components.md](../components.md).

The full diagram (components, signing controls, information flows and the detail behind each) is
[`diagram/6522_architecture.svg`](../../diagram/6522_architecture.svg).

## Information flows

```
                                    ┌──────────────────────────── your computer ─────────────────────────────┐
                                    │                                                                          │
 you ──type, paste, upload, click──▶│ wallet page (browser)                                                    │
                                    │   ├─ secret check ── blocks before anything is sent                      │
                                    │   ├─ chat request (real values) ─────────▶ chat server (127.0.0.1:8000)  │
                                    │   │                                          ├─ guardrails               │
                                    │   │                                          ├─ hide values (hosted)     │──▶ hosted model (placeholders only)
                                    │   │                                          ├─ local model ◀────────────│    or nothing, with the local model
                                    │   │◀── tool calls (values restored) ─────────┤                           │
                                    │   ├─ tool registry: reads, checks, proposals │                           │
                                    │   ├─ intent layer, checks, budgets           ├─ /rpc, /light relays ─────│──▶ chain nodes (through Tor if set)
                                    │   ├─ review card ── your click               ├─ /explorer ───────────────│──▶ Etherscan (optional)
                                    │   └─ send ──────────────────────────────────────────────────────────────│──▶ MetaMask ──▶ its node ──▶ chain
                                    │                                                                          │
                                    │ document reader (127.0.0.1:8001) ─ isolation ─ visible text ─▶ chat server store
                                    │                                   └─ typed links ─────────────────────────│──▶ website (through Tor if set)
                                    └──────────────────────────────────────────────────────────────────────────┘
```

## Programs

| Program | Page | Code |
|---|---|---|
| Wallet page | [wallet-page](wallet-page/README.md) | `apps/web`, `packages/core`, `packages/adapters` |
| Chat server | [chat-server](chat-server/README.md) | `packages/agent` |
| Document reader | [document-reader](document-reader/README.md) | `packages/security/document_reader` |
| MCP server | [features/mcp](../features/mcp/README.md) | `apps/mcp` |
| `ethps` command | [ethps-command](ethps-command/README.md) | `scripts/ethps` |
| Shared contracts | [shared-contracts](shared-contracts/README.md) | `packages/contracts`, `packages/shared` |

## Signing authority, in one line each

- **Wallet page:** can ask the wallet to sign, only after your click on a card. Holds no key.
- **Chat server:** cannot sign from your account. Holds the optional session key for automatic payments and signs with it only when the page asks, inside the permission you granted. Otherwise forwards already signed transactions.
- **Document reader:** cannot sign, cannot reach the wallet.
- **MCP server:** cannot sign. Relays tool calls to the page.
- **Model:** cannot sign. Reads and proposes through 35 tools.
- **Your wallet:** signs, after its own confirmation.
