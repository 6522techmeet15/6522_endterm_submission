# Several payments at once

[docs](../../../README.md) > [features](../../README.md) > [payments](../README.md) > several-payments

"Pay Rahul 0.01, Riya 0.02 and Sam 5 USDC", or "pay every line of this invoice".

| | Group |
|---|---|
| **Model proposes** | `propose_batch_payment` with 2 to 100 payments, or `propose_group` with up to 100 cards already made. More than 10 are sent in groups of up to 10, one after another |
| **You approve** | each payment on its own row with its own checks and ticks, then one **Send together**. For a document, one "I checked every payment above" gives each payment its ticks |
| **Wallet signs** | one EIP-5792 call bundle per group: all of the group's payments happen, or none does. One fee per group. The next group appears after you confirm one; if a group fails or you reject it, the rest are not sent, and groups already confirmed stand |
| **Leaves the computer** | one transaction per group that pays every recipient in it. Note: this links those recipients to each other on chain, which separate payments would not |

Each payment is checked exactly like a single transfer. If one is refused, none is proposed. The group also checks the totals against your balance, limits and budgets, refuses duplicates, and test-runs the whole bundle before the wallet is asked.

Grouping needs a wallet that can send several calls together (MetaMask does). The card has its own digest. If the group ends before anything is sent, each payment goes back to its own card.

A token swap that needs an approval is grouped by the app itself (approval and swap together), so the assistant does not group it again.

Back to [payments](../README.md).
