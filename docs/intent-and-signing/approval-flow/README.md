# The approval flow

[docs](../../README.md) > [intent-and-signing](../README.md) > approval-flow

What you approve must be exactly what is signed. This page follows one card from proposal to a confirmed transaction.

## 1. The card

A proposal that passed its checks becomes a card in the page. It shows ([review.ts](../../../source/packages/core/controller/review.ts)):

- recipient, amount, token, network and fee, with token labels from the trusted list, never from the token contract;
- every warning (first payment to this address, not in your address book, unlisted token);
- what you still have to do: a **tick** for each value that did not come from your own typed words (a document's address, an ENS name's address, a worked-out amount), a separate acknowledgement for an unlisted token;
- a countdown: the card expires after 5 minutes.

The model's messages and the app's own messages look different on screen, so the model cannot write text that looks like a card or an app warning.

## 2. Proceed

When you press Proceed, the page records your approval of **exactly the card you saw** ([sending.ts](../../../source/packages/core/controller/sending.ts)):

- **Digest.** The card carries a sha256 digest of chain ID, sender, recipient, value, call data and gas limit ([approval.ts](../../../source/packages/core/authorization/approval.ts)). Approval passes the digest shown on screen; if the stored proposal no longer matches it, the proposal is cancelled with `APPROVAL_MISMATCH`.
- **Ticks.** Every value the card asked about must be ticked by you. Missing ticks keep the card waiting.
- **Still holds.** The card has not expired; a dollar payment's price still holds; an ENS name still points to the same address.
- **Your port only.** Approving and sending exist only on the page's trusted port. The model's tools are on a different port with no such method.

## 3. Checks again, then the wallet

Right before the wallet is asked, the page:

1. checks the stored transaction is still exactly what was approved;
2. runs every check again against fresh chain state (balance, limits, network, contract code);
3. reserves the payment in your daily and weekly budgets in one step;
4. asks the wallet to send. **The wallet shows its own confirmation.** You can still reject there, and nothing is sent.

A wallet or network switch during these steps stops the send.

## 4. After sending

The page reads the broadcast transaction back and compares **sender, recipient, amount, data and chain** with what you approved. A difference adds a warning at once telling you to check the wallet's activity list. A different gas limit is noted too (normal if you edited the fee in the wallet). The transaction counts as done only after a successful receipt.

## Several payments together

A group (2 to 10 payments) is sent as one transaction where all happen or none does. A request of up to 100 payments is sent as groups of up to 10, one confirmation each: the next group appears after you confirm one, and if a group fails or you reject it, the rest are not sent while groups already confirmed stand. You check each payment, then press Send together once. The group has its own digest, and each payment's own ticks are still required. If one payment in a group request is refused, none is proposed.

## What gets recorded

Every state change becomes an audit event (proposal created, sign requested, broadcast, rejected, failed) without raw prompts, secrets or personal data ([events.ts](../../../source/packages/core/audit/events.ts)), and an activity row you can read in Settings.

## Card states

`awaiting_user_approval` → `approved` → `wallet_requested` → `submitted` → `confirmed` (or `reverted` on chain). It can also end as `rejected_by_checks`, `rejected_by_user`, `cancelled`, `failed`, `invalidated` or `expired`. Automatic payments use `auto_authorised` and `session_signing` instead of your click ([proposal-store.ts](../../../source/packages/core/controller/proposal-store.ts)). An approved card cannot be approved again; to repeat a payment, ask for a new one.

Back to [intent-and-signing](../README.md).
