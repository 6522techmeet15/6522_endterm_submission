# Features

[docs](../README.md) > features

Everything a user can do with ETHPS. Each page has a short table with the four things the problem statement asks to be shown for every task:

| Row | Meaning |
|---|---|
| **Model proposes** | the tool call the assistant makes |
| **You approve** | what the card shows and what you must tick or press |
| **Wallet signs** | what your wallet is asked to sign |
| **Leaves the computer** | what reaches an outside service or public data |

"Leaves the computer" assumes the default local model. With a hosted model, add the chat with private values hidden ([hidden values](../privacy/hidden-values/README.md)).

## Pages

| Page | What you can do |
|---|---|
| [payments](payments/README.md) | send ETH or a token to a contact, an address or an ENS name, in ETH, tokens or dollars, one or several at once |
| [swaps](swaps/README.md) | swap ETH and listed tokens on Uniswap |
| [limit-orders](limit-orders/README.md) | sell at a price you set, through CoW Protocol |
| [automations](automations/README.md) | scheduled and recurring payments, automatic payments to contacts, the smart account, the panic button |
| [wallet-info](wallet-info/README.md) | balances, token approvals and revoking them, address safety checks, network fees |
| [history](history/README.md) | recent activity and full on-chain history |
| [documents](documents/README.md) | read and pay from PDFs, pictures and web pages |
| [chat](chat/README.md) | chats, clarification buttons, choosing a model per chat |
| [direct](direct/README.md) | send, swap or place an order without the assistant |
| [mcp](mcp/README.md) | use ETHPS from Claude Code, Codex or Claude Desktop |
| [settings](settings/README.md) | limits, budgets, private words, contacts, wallet, emergency |

## The 35 tools

The model's whole interface is in [agent-tools.json](../../source/packages/contracts/tools/agent-tools.json): 20 read-only tools, 2 checks that only preview, and 13 proposal tools: 12 that make a card and one (`revoke_proposal`) that withdraws a card still waiting. None of them approves, signs or sends.
