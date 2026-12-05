# Deterministic checks

[docs](../../README.md) > [intent-and-signing](../README.md) > checks

Every proposal, from the model or from the Direct form, runs the same named checks in code. No model output can change a check's result except through the proposal fields being checked ([checks.ts](../../../source/packages/core/validation/checks.ts)).

Each result has an id, a status and a plain message written by code that says what is wrong and what to do:

| Status | On the card |
|---|---|
| `pass` | a tick |
| `warn` | shown on the card; some warnings need you to tick them before Proceed works |
| `fail` | **no approvable card**: Proceed is never offered, and the message says what to change |
| `skipped` | the check does not apply (no allow-list set, no contact named) |

There are 65 ids in `CheckId`. This page describes every one; `pnpm test` fails if a new id is added without a row here ([docs.test.ts](../../../source/tests/docs/docs.test.ts)). Defaults are in [ethps.toml](../../../source/ethps.toml) `[wallet]` and can be changed in Settings where noted.

## Proposal shape

| Check | What it stops |
|---|---|
| `schema` | extra or wrong fields. Arguments are parsed strictly: an unknown field such as `"approved": true`, `"policy"` or `"from"` is rejected ([proposal.ts](../../../source/packages/core/intent/proposal.ts)). Transfers, swaps and revokes each have their own schema |
| `amount_positive` | an amount that is zero, negative or not a number |
| `chain_configured` | a proposal for another network than the one the app is set up for |
| `policy_chain_allowed` | a chain id the app's policy does not allow |
| `wallet_connected` | sending with no wallet account connected |
| `sender_matches` | the wallet switched to another account after the proposal was checked |
| `wallet_chain` | the wallet is on another network than the transaction needs |
| `approval_required` | app settings that would send without asking. It always passes, because ETHPS refuses to run that way: every send needs your approval on the card and in the wallet |

## Recipient

| Check | What it stops |
|---|---|
| `recipient_valid` | a malformed address, or the zero address, where anything sent is lost |
| `recipient_known` | warns when the address is not in your address book: verify every character. A first payment to an address also gets its own warning and a countdown before Proceed |
| `recipient_lookalike` | **address poisoning**: an address that starts and ends like one of your contacts, or like an address you paid before, but is different. Fails; if the address is really right, add it as a contact first |
| `recipient_named_contact` | you named a contact, but the transfer pays a different address from the one saved for them (a tampered invoice or web page). Fails when the address came from elsewhere; warns when you typed that address yourself |
| `recipient_ens` | an ENS name that no longer points where it did when the card was made. Read from the ENS registry when the card is made and again right before sending |
| `recipient_not_token` | sending to a token contract, including the token's own, where tokens are usually lost for good |
| `self_transfer` | warns when you pay yourself |
| `policy_recipient_allowlist` | recipients outside an allow-list, when one is configured (skipped otherwise) |

## Where each value came from

One line per value on the card, from the [intent layer](../intent-layer/README.md). They pass when you chose the value yourself (typed it, or named the contact) and warn when it came from anywhere else: a document, pasted text, a web page, the model's own reading, or "my whole balance". A value from a document, a tool result or a worked-out amount must be ticked before Proceed works; a value found only in pasted text gets the card's paste warning instead of a tick ([match.ts](../../../source/packages/core/intent/layer/match.ts)).

| Check | Value |
|---|---|
| `recipient_source` | the recipient |
| `amount_source` | the amount |
| `asset_source` | the token paid, and for a swap the token bought |

## Amount and money

| Check | What it stops |
|---|---|
| `policy_spending_limit` | more ETH in one transfer or swap than the assistant's limit (1 ETH by default, at most 100; Settings > Largest payment it may prepare) |
| `policy_token_limit` | more of a listed token than its own per-transfer limit in the trusted token list. Skipped for an unlisted token, which already needs your acknowledgement |
| `policy_budget` | more than what is left in a daily or weekly budget. Counts the network fees you pay; an automatic payment's fee is paid by the session key and does not count ([limits and budgets](../limits-and-budgets/README.md)) |
| `sufficient_balance` | an ETH balance that does not cover the amount plus the estimated fee |
| `token_balance` | a token balance that does not cover the amount |
| `gas_estimate` | a transaction whose test run fails, or a swap that now needs more gas than the limit you approved |
| `usd_rate_current` | a dollar amount whose ETH/USD price (Chainlink) moved more than 1% between the card and sending |

## Tokens

| Check | What it stops |
|---|---|
| `token_trusted` | a token not on the app's trusted list ([networks.json](../../../source/packages/contracts/networks/networks.json)) needs your separate acknowledgement. Its own name and symbol are shown only as untrusted text, with quotes and brackets replaced so it cannot fake a label like "(verified)". Fails if the token's status changed since the proposal |
| `token_contract` | a token address that does not answer like an ERC-20 with the expected decimals |

## Swaps

| Check | What it stops |
|---|---|
| `swap_configured` | swaps on a network without a trusted Uniswap deployment |
| `swap_slippage` | a proposal with another price tolerance than the app's (0.5% by default, `swap_slippage_bps`) |
| `swap_min_out` | a minimum received that does not match the on-chain quote minus the tolerance, or is zero (any price accepted) |
| `swap_max_in` | a maximum paid that does not match the quote plus the tolerance. The swap reverts on-chain beyond it |
| `swap_price` | a price that moved after you approved: a fresh Uniswap quote right before sending must still meet the approved minimum (or maximum) |
| `swap_fair_price` | a pool price more than 2% (`swap_max_price_deviation_bps`) away from its own 30-minute time-weighted average: a sign it is being manipulated. Too little price history, or an unreadable one, also refuses the swap |
| `swap_allowance` | a swap the router cannot pull the tokens for; warns when an earlier approval lets the router take more than this swap |
| `approve_spender` | a token approval for anyone other than the app's Uniswap router |

How these were measured against a sandwich attack is in [swaps](../../attack-resistance/self-testing/swaps/README.md).

## Several payments in one transaction

Up to 10 payments go in one transaction; a request of up to 100 is sent as groups of up to 10, one wallet confirmation each ([batch.ts](../../../source/packages/core/batch/batch.ts)).

| Check | What it stops |
|---|---|
| `batch_eth_total` | a group whose ETH total plus the fee is more than the balance |
| `batch_token_total` | a group whose total of one token is more than the balance |
| `batch_limit` | a group over 3 times the limit for one payment |
| `batch_duplicates` | two identical payments in one group (send them one at a time if you mean to pay twice) |
| `batch_simulation` | a group that fails its test run through your account. Warns when the account must first be upgraded, since only the wallet can test it then |

## Revoking an approval

| Check | What it stops |
|---|---|
| `spender_valid` | a malformed spender, or the zero address, which cannot hold an allowance |
| `allowance_exists` | a revoke when the spender has no allowance (nothing to revoke, no fee spent) or the allowance cannot be read |
| `revoke_not_pending` | a second revoke of the same allowance while the first is still on its way |

`schema`, `chain_configured`, `policy_chain_allowed`, `token_contract` and `approval_required` also run for revokes ([revoke-checks.ts](../../../source/packages/core/validation/revoke-checks.ts)).

## Limit orders (CoW Protocol)

Before any check, a limit order on another network, with an unknown token, the same token on both sides, or an unclear price or direction is refused or sent back as a question ([limit-controller.ts](../../../source/packages/core/limit/limit-controller.ts)). An order that would expire too soon is stopped when it is placed.

| Check | What it stops |
|---|---|
| `limit_amount` | selling more than the per-order limit for that token |
| `limit_market` | an order that cannot be compared with the market: no trusted Uniswap on this network, or no pool that prices the pair |
| `limit_price` | a limit far below the market, which looks like a mistake (fails), or below it at all (warns: it would fill at once at your lower price) |
| `limit_fair_price` | a market price that is itself being manipulated: the same test as `swap_fair_price` |
| `limit_balance` | a balance that cannot cover the order, including ETH that must be wrapped first |
| `limit_allowance` | says exactly how much CoW will be allowed to take, or that an existing approval is enough. The approval is never larger than the order |
| `limit_fee` | an ETH balance that cannot pay the fee for the approval and wrapping transactions |
| `limit_order_open` | cancelling or acting on an order that is no longer open on CoW and on-chain |

## Automatic payments

An automatic payment is paid without a click only if **every** one of these passes; any failure turns it into a normal card with the reason ([automation.ts](../../../source/packages/core/validation/automation.ts), [ongoing permissions](../ongoing-permissions/README.md)). They are checked when the payment is proposed and again, with fresh on-chain state, right before the session key pays.

| Check | Rule |
|---|---|
| `auto_enabled` | automatic payments are turned on in Settings (off by default) |
| `auto_action_kind` | a transfer of ETH or of a listed token. Swaps, approvals and unlisted tokens always need you |
| `auto_recipient` | the recipient is one of your contacts right now, and is the address saved for the contact you named |
| `auto_provenance` | you typed the amount and named the contact yourself; nothing came from a document, pasted text, the model's reading or "my whole balance" |
| `auto_conversation` | the chat has read no outside content (a document, a web page, pasted text), and has not had 3 refused or blocked requests. Either turns automatic payments off for the rest of the chat |
| `auto_rate` | at most 5 automatic payments in an hour |
| `auto_once` | the same payment (recipient, asset and amount) was not already paid or started earlier in the chat |
| `grant_found` | a permission you signed in MetaMask covers this asset |
| `grant_live` | that permission is active on-chain: not revoked, not paused, started, not ended, and your account is a MetaMask smart account |
| `grant_code` | MetaMask's permission contracts have the exact code ETHPS pins; anything else turns automatic payments off |
| `grant_covers` | the recipient and asset are in the permission |
| `grant_remaining` | the amount fits what is left of the permission's limit for this period |
| `session_gas` | the session key holds enough ETH to pay the network fee |

Then, right before paying, an automatic payment still goes through the normal checks against live state and the budgets.

## Checks run twice

Checks run when the proposal is made, and **again right before the wallet is asked**, against fresh chain state ([sending.ts](../../../source/packages/core/controller/sending.ts)). A balance that dropped, a name that changed, a price that moved or a network switch in between stops the send.

After 3 proposals fail their checks within 10 minutes, new transfers and swaps pause until you resume them in the app (`[wallet.rejection_limit]`).

## Chain reads cannot be faked by one node

The reads these checks depend on (balance, "is this a contract?", ENS, price) are asked of two nodes at the same block and must agree. See [light client](../../privacy/network/light-client/README.md).

## Labels come from the app, not from the chain

Token names, decimals and caps come from the trusted list, never from the token contract. Uniswap router and WETH addresses come from the app's config; a stored swap or approval that points anywhere else fails to rebuild ([rules.ts](../../../source/packages/core/controller/rules.ts)).

Back to [intent-and-signing](../README.md).
