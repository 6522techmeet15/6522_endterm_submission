# Scheduled and recurring payments

[docs](../../../README.md) > [features](../../README.md) > [automations](../README.md) > scheduled-and-recurring

"Pay Riya 0.05 ETH on 1 December." "Send Sam 10 USDC every week until 31 January."

| | Scheduled or recurring |
|---|---|
| **Model proposes** | `propose_scheduled_payment` (once, from a date, within a window of days) or `propose_recurring_payment` (an amount per day, week or N days, from a start date until an end date). "today", "tomorrow", "day after tomorrow", "in N days" and "in N weeks" (with a time such as 9am) are copied from your words and worked out by the app from this computer's clock; other dates the model writes in full from when you sent the message, and the card shows the exact date either way. Never from documents. A repeat period of "month" is read as 30 days, as MetaMask periods have a fixed length ([dates.ts](../../../../source/packages/core/automations/dates.ts)) |
| **You approve** | a card with recipient, amount, period and dates. If your words never asked for a later or repeated payment, the card asks you to tick the timing. You press Open |
| **Wallet signs** | an ERC-7715 permission in MetaMask's own screen: at most this amount, per period, to this recipient, between these dates. A plain account first gets the smart account upgrade. For ETH, when a live spend limit you granted covers it, MetaMask does not open: after you approve the card, the app's session key signs the payment inside that spend limit, bounded by it and by this payment's recipient, amount and dates |
| **Leaves the computer** | granting: nothing on chain. Each payment: a transfer, which also reveals the permission's terms |

## Paying when due

- **Pay now** in Activity, from your own wallet.
- A **claim link** on the card. Anyone who has it can collect a due payment, always to the named recipient, and pays the fee. The link holds only the signed permission, in the URL fragment, never a key ([claim-link.ts](../../../../source/packages/core/automations/claim-link.ts)). The recipient opens it under "Receive a payment"; the page asks the contracts first whether a claim would go through, and only a real click on Claim sends anything.

## Turning one off

`propose_revoke_permission` or the list in Settings: `disableDelegation` on chain, after your MetaMask confirmation.

Back to [automations](../README.md).
