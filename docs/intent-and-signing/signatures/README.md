# What each signature authorises

[docs](../../README.md) > [intent-and-signing](../README.md) > signatures

The problem statement asks every team to say which tasks are on chain, which are signed off chain, and what each signature allows. Every row below is signed by **your wallet**, after an ETHPS card and on the wallet's own screen, except where the signer column says otherwise. Every transaction is built by ETHPS's code from checked values, never from model text ([transaction.ts](../../../source/packages/core/transaction/transaction.ts)).

## On-chain transactions

| Task | Signer | What the signature allows | Bounded by |
|---|---|---|---|
| ETH transfer | your wallet | send exactly this amount to this address, once | the digest you approved; the wallet's confirmation |
| Token transfer | your wallet | `transfer(to, amount)` on this token contract, once | same |
| Token approval for a swap | your wallet | `approve(router, amount)`: the app's Uniswap router may take **exactly** this swap's amount of this token | the router comes from the app's config; the amount is the swap's own ([approve.ts](../../../source/packages/core/intent/approve.ts)) |
| Swap | your wallet | swap on Uniswap through the app's router, receiving at least the minimum (or paying at most the maximum), paid out to **your own account** | the slippage limit and the on-chain quote |
| Revoke | your wallet | `approve(spender, 0)`: removes one allowance. It cannot grant or raise one | |
| Group of payments | your wallet | one EIP-5792 call bundle: every payment in it happens, or none does | each payment's own checks, the group's totals and digest |
| Turn a permission off | your wallet | `disableDelegation` on MetaMask's DelegationManager | |
| Panic button | your wallet | one bundle: every live approval to 0, every live permission off, optionally balances to a backup address | |
| Smart account upgrade | your wallet | an EIP-7702 delegation of your account to MetaMask's smart account code. Address and balances stay; you can switch back in MetaMask | |
| Cancel a limit order on chain | your wallet | invalidate one order on CoW's settlement contract, final, costs a fee | |
| Automatic payment | **session key** | redeem your permission for one payment | the permission's terms, enforced by MetaMask's contracts, plus ETHPS's rules ([ongoing permissions](../ongoing-permissions/README.md)) |
| Claiming a scheduled payment | **whoever holds the claim link** (their own wallet pays the fee) | redeem a due payment | the money only goes to the named recipient, only what is due |

## Off-chain signatures

| Task | Signer | What the signature allows | Bounded by |
|---|---|---|---|
| Limit order (CoW) | your wallet, EIP-712 | CoW's solvers may sell exactly this amount of one token for **at least** the limit price, before the expiry, all at once | ETHPS builds the order: the receiver is always you, the fee field is always 0, partial fills are off, and `appData` is the empty object ([cow-order.ts](../../../source/packages/core/limit/cow-order.ts)). Selling ETH first wraps it (a transaction), and CoW gets an exact approval (a transaction) |
| Cancel a limit order (free mode) | your wallet | a signed request asking CoW to drop the order. No fee, but an order already being filled may still go through | |
| Scheduled, recurring or automatic-payment permission | your wallet, ERC-7715 through MetaMask's own screen | the named delegate (the session key, or anyone holding the claim link) may pay at most this amount per period, to this recipient, from this date until the end date | MetaMask's enforcer contracts. ETHPS checks MetaMask's answer against what it asked for before using it ([grant.ts](../../../source/packages/core/permissions/grant.ts)) |
| ETH scheduled or recurring payment inside a spend limit | **session key**, after you approve the ETHPS card; MetaMask does not open | pay this recipient at most this amount, once or per period, between these dates | the spend limit you signed, enforced by MetaMask's contracts, and the payment's own recipient, amount and dates ([service.ts](../../../source/packages/core/automations/service.ts)) |

## What no signature in ETHPS does

- No unlimited token approvals. Every approval is for an exact amount.
- No approval to a spender taken from model output. Spenders come from the app's config.
- No swap or order that pays anyone but you.
- No signing by a server. The chat server's relay only forwards a transaction that is already signed.
- No key held by our team.

Back to [intent-and-signing](../README.md).
