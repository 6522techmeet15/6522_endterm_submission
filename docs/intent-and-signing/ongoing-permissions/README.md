# Ongoing permissions

[docs](../../README.md) > [intent-and-signing](../README.md) > ongoing-permissions

Some payments should happen later or without a click: rent every month, pocket money every week, a small payment to a friend you pay all the time. ETHPS supports these through MetaMask's permissions, with limits enforced on chain and more rules on top.

## The building blocks

| Piece | What it is |
|---|---|
| ERC-7715 permission | a signed permission you grant in MetaMask's own screen: who may pay, which asset, how much per period, between which dates |
| MetaMask Delegation Framework | the contracts that enforce those terms. A payment outside them fails on chain whatever any program asks |
| EIP-7702 smart account | MetaMask's smart account, which these permissions need. A plain account is upgraded with a button on the permission's card; address and balances stay the same, and you can switch back in MetaMask |
| Session key | a key the chat server creates on your computer for automatic payments only, kept in a file only your account can read and never in the browser. It holds a little ETH for gas and can move your money only inside a permission you granted ([session_keys.py](../../../source/packages/agent/session_keys.py)) |

The assistant can only **propose** a permission. You press the card's Open button and approve in MetaMask. Every permission ETHPS reads back is rebuilt from its signed form and checked against its saved request, so edited browser storage cannot make ETHPS believe a permission is wider than what the contracts enforce ([automatic-executor.ts](../../../source/packages/adapters/wallets/session/automatic-executor.ts), [grant.ts](../../../source/packages/core/permissions/grant.ts)).

## Scheduled and recurring payments

"Pay Riya 0.05 ETH on 1 December", "send Sam 10 USDC every week until 31 January". The permission lets exactly that amount go to that recipient, once or per period, until the end date. When a payment is due, you can press **Pay now** in Activity, or share the card's **claim link**: anyone with it can collect a due payment, always to the named recipient, paying the network fee themselves. The link holds the signed permission only, never a key, in the URL fragment that browsers do not send to servers ([claim-link.ts](../../../source/packages/core/automations/claim-link.ts)).

## Automatic payments

**Off by default.** You turn them on in Settings and grant a permission in MetaMask. After that, a transfer the assistant proposes can be paid by the session key without a click, but only if every rule below holds. If any rule fails, nothing is refused: the payment simply becomes a normal card for you to approve ([automation.ts](../../../source/packages/core/validation/automation.ts), [automatic.ts](../../../source/packages/core/controller/automatic.ts)).

| Rule | Check id |
|---|---|
| Automatic payments are on in this app | `auto_enabled` |
| A transfer of ETH or a listed token. Swaps, approvals and unlisted tokens always need you | `auto_action_kind` |
| The recipient is one of your contacts, checked live (a contact removed since no longer counts) | `auto_recipient` |
| You typed the amount and named the contact yourself. Not from a document, pasted text, a worked-out amount or your whole balance | `auto_provenance` |
| This chat has read no outside content (a document, a web page, pasted text, an unlisted token's text) and has had fewer than 3 refused or blocked requests. Only a new chat resets this | `auto_conversation` |
| At most 5 automatic payments in any rolling hour | `auto_rate` |
| A permission from your wallet covers this asset, is active on chain, and covers this recipient | `grant_found`, `grant_live`, `grant_covers` |
| MetaMask's permission contracts still have the pinned code | `grant_code` |
| Within the period's limit | `grant_remaining` |
| Enough ETH on the session key for gas | `session_gas` |

Before anything is signed, the card shows for 10 seconds ("Pays automatically in N s") with a **Don't send** button. On top of that, every **normal** check and the intent layer run again against fresh state right before paying, and the payment counts towards your daily and weekly budgets. The session key simulates first and never sends what the simulation refuses. Several automatic payments from one chat turn go in one transaction, all or nothing; if the contracts refuse them together, each is tried alone and the rest become cards.

The automation only ever loses power by itself: reading outside content or a run of refusals turns it off for that chat. Only you can turn it back on, by starting a new chat.

## Taking it back

| How | What it does |
|---|---|
| `propose_revoke_permission` or the Settings list | turns one permission off for good on chain (`disableDelegation`), after your MetaMask confirmation |
| `propose_revoke` | sets one token approval to 0 |
| Panic button / Lock everything | every approval to 0 and every permission off in one transaction, optionally moving balances to a backup address |

You delete the session key yourself with **Delete key** on the permissions page: it first sends any ETH left on the key back to you, and any permission granted to it stops working.

## The honest limit

Code running in the page with the chat token can ask the chat server to sign with the session key, and the key is not encrypted at rest because payments run unattended. ETHPS does not pretend otherwise ([security](../../attack-resistance/security/README.md#the-session-key-for-automatic-payments)). What bounds the damage is the on-chain permission: its recipient, its amount per period and its end date, which only you granted and which the contracts enforce.

Back to [intent-and-signing](../README.md).
