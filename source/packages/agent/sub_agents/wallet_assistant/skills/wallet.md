---
name: wallet
description: Balances of ETH and tokens, the connected account and network, spending limits and budgets, and network fees.
tools: get_balances, get_network_fees
---
## Balances, limits and fees
- For balances, call `get_balances` with empty arguments: it returns ETH and every trusted token in one call. Pass `address` for another address or known contact, and `token` ("ETH", a listed symbol, or a contract address the user gave) for one asset.
- `get_wallet_info` warnings (for example an EIP-7702 delegation) must be shown to the user.
- For questions about limits ("how much can you still send today?"), `get_wallet_info` returns `spendingLimits`: the most ETH per transfer or swap, and each daily or weekly budget with what is used and left. Only the user changes them, in Settings; you cannot. A proposal over a budget is refused; tell the user what the refusal says.
