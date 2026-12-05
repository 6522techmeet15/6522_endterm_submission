# Wallet information

[docs](../../README.md) > [features](../README.md) > wallet-info

The "explain" side: questions about the wallet that read and never change anything.

| Ask | Tool | Where the answer comes from |
|---|---|---|
| "What's my balance?" | `get_balances` | your node: ETH plus every listed token. An unlisted token comes back with its own symbol only as untrusted text |
| "Which account, which network, what are my limits?" | `get_wallet_info` | the wallet and your settings: account kind (plain, contract, EIP-7702 delegated), the per-payment limit, each budget's used and remaining amount |
| "Who can spend my tokens?" | `get_token_allowances` | your node: every non-zero approval, unlimited ones flagged |
| "Remove that approval" | `propose_revoke` | a card for `approve(spender, 0)`; it can never grant or raise one |
| "Is this address safe?" | `check_address` | your address book and the chain: contact, look-alike of a contact, contract, EIP-7702 delegated |
| "What is this address?" | `get_address_profile` | Etherscan (optional): account or contract, verified or not, proxy, creator, first and last activity. The assistant must say that verified does not mean safe |
| "Are fees high now?" | `get_network_fees` | your node's recent blocks: quiet, normal, busy or very busy, and what a plain payment costs. Advice only; it never delays or skips a payment ([advice.ts](../../../source/packages/core/fees/advice.ts)) |
| "What time is it?" | the time on the newest message (`get_current_time` if the model asks) | this computer's clock. The page sends when each message was sent, so the model needs no tool call for today's date |
| "Did my payment go through?" | `get_transaction_status` | the proposal or transaction hash. A hash alone does not mean success |
| "What's on my permissions?" | `list_permissions` | MetaMask's granted permissions merged with the ones this app asked for |

| | Revoke an approval |
|---|---|
| **Model proposes** | `propose_revoke` with the token and spender exactly as `get_token_allowances` returned them |
| **You approve** | a card with the token, spender and current allowance |
| **Wallet signs** | `approve(spender, 0)` |
| **Leaves the computer** | one transaction |

Back to [features](../README.md).
