# Payments

[docs](../../README.md) > [features](../README.md) > payments

"Send 0.05 ETH to Rahul", "pay 0x70997970... 10 USDC", "send 0.1 ETH to alice.eth", "pay $10 to Riya", "send half of what I paid Sam last week".

| | Single transfer |
|---|---|
| **Model proposes** | `propose_transfer` with recipient (contact name, address or ENS name) and amount (`amountEth`, `amount` with `token`, `amountUsd`, or `wholeBalance`). An `amount` with no token counts as ETH only when the call itself says ETH (`action: "transfer_eth"` or `token: "ETH"`); one that names no asset is refused, so a token amount never becomes ETH ([proposal.ts](../../../source/packages/core/intent/proposal.ts)). `check_transfer` previews without a card |
| **You approve** | a card with recipient, amount, token, network, fee and warnings; a tick for a value from a document, a tool result or a worked-out amount, and a paste warning for one found only in pasted text; an acknowledgement for an unlisted token |
| **Wallet signs** | one transaction: ETH to the recipient, or `transfer(to, amount)` on the token |
| **Leaves the computer** | the transaction, through your wallet's node. Chain reads for the checks go to your wallet's node and the second node |

## Pages

- [recipients](recipients/README.md): contacts, typos, ENS names and raw addresses
- [amounts](amounts/README.md): ETH, tokens, dollars, worked-out amounts, the whole balance
- [several-payments](several-payments/README.md): paying 2 to 10 people in one transaction

## The checks

All of [checks](../../intent-and-signing/checks/README.md) apply: limits and budgets, balance, network, look-alike addresses, named-contact mismatch, token list. Only listed tokens get a name and a cap from the app; any other token needs your explicit acknowledgement and shows its own name only as untrusted text.

## Tools

`propose_transfer`, `compute_amount`, `propose_group`, `propose_batch_payment`, `revoke_proposal` (withdraw a card still waiting). The model proposes straight away: `propose_transfer` looks up the name, checks the address and runs every check itself, and the page asks you about anything missing or unclear. `check_transfer`, `resolve_recipient`, `check_address` and `compute_usd_to_eth` answer questions ("would this go through?", "is this address safe?", "how much ETH is $50?") and make no card; the model gets them only for such a question.

Back to [features](../README.md).
