# Running locally

[docs](../../README.md) > [user-control](../README.md) > running-locally

## What runs on your computer

| Program | Port (default) | Started by | Needed when |
|---|---|---|---|
| Wallet page | 5173 | `./ethps start` or `pnpm dev:web` | always |
| Chat server | 8000 | `./ethps start` or `pnpm chat:server` | always (for the chat page) |
| Document reader | 8001 | `./ethps start` | reading documents and links |
| Control server | 8002 | `./ethps start` only | Settings > System in the page |
| Ollama | 11434 | `./ethps start` or `ollama serve` | the local model |
| Anvil (local chain) | 8545 | `pnpm anvil` | `network.name = "anvil"` |
| MCP wallet page | 5180 | Claude Code, Codex or Claude Desktop | using ETHPS from those assistants |
| CoW order book stub | 8091 | `pnpm cow:stub` | limit orders on Anvil |

Every one of them listens on 127.0.0.1 only ([server_process.py](../../../source/packages/agent/server_common/server_process.py)). Ports are in [ethps.toml](../../../source/ethps.toml) `[ports]`, with fallbacks in `[fallback_ports]` if a port is taken.

`./ethps start` starts what your setup needs, opens the page and stops everything on Ctrl+C. `./ethps start --background`, `./ethps status` and `./ethps stop` do the same without keeping a terminal open. The ETHPS desktop icon runs `./ethps open`, so after setup nobody needs a terminal at all.

## What it reaches outside your computer

Only what you chose, and each of these can be swapped or turned off:

| Outside service | When | How to avoid it |
|---|---|---|
| Your wallet's node (MetaMask uses its own) | always, to read the chain and send | set your own node in your wallet, or run Anvil |
| A second node for payment reads (Helios light client through the chat server, or the network's public node) | payment checks on a public network | `network.rpc_url` with your own node, `use_public_rpc = false` |
| A hosted model | only if `model.provider` is a hosted one | use the default local model |
| Etherscan | only with `ETHERSCAN_API_KEY` set | leave it empty: history comes from your node instead |
| Google Safe Browsing | only with `SAFE_BROWSING_API_KEY` set | leave it empty |
| ScamSniffer's scam list | the document reader downloads it at most once a day | it is a whole-list download, so nobody learns which links you check |
| CoW order book | only for limit orders | do not use limit orders |
| GitHub | only for updates of an installed copy, with `gh` logged in | update by hand |

Each of these can go through Tor or another proxy. See [network privacy](../../privacy/network/README.md).

## Nothing depends on our team

- No ETHPS account, no licence server, no telemetry.
- Releases are files you download once. An installed copy checks itself against its own hash list and needs nothing from us to run.
- The models we trained (scope guard and span tagger, about 50 MB) ship with the code or the release.
- Settings are plain files: `ethps.toml` for defaults, `ethps.local.toml` for your changes, `.env` for secrets.

Back to [user-control](../README.md).
