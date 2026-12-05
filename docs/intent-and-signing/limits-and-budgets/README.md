# Limits and budgets

[docs](../../README.md) > [intent-and-signing](../README.md) > limits-and-budgets

You set these in the page's Settings. The assistant can read them (`get_wallet_info` reports them) and can never change them: there is no tool for it, and the settings are not on the agent's port.

## Per payment

| Limit | Default | Where |
|---|---|---|
| Most ETH one assistant transfer or swap may move | 1 ETH, up to a ceiling of 100 ETH | Settings; defaults in [ethps.toml](../../../source/ethps.toml) `[wallet]` |
| Most of each listed token per transfer | per token, for example 1000 USDC on Sepolia | the trusted token list, [networks.json](../../../source/packages/contracts/networks/networks.json) `maxTransfer` |
| Swap slippage | 0.5% below the on-chain quote | `wallet.swap_slippage_bps` |
| Swap price deviation | 2% from the pool's 30-minute average | `wallet.swap_max_price_deviation_bps`, `swap_price_window_s` |

Transfers you make in MetaMask yourself are not limited by ETHPS.

## Daily and weekly budgets

At most this much of one asset in a rolling day or week, counted over **every** way the app sends: single payments, groups, automatic payments, dollar payments and swaps. The network fee counts towards the ETH budgets ([budgets.ts](../../../source/packages/core/permissions/budgets.ts)).

- Spending is recorded only when a payment goes to the wallet, after its last checks, and taken out again if nothing was sent (rejected in MetaMask, failed, returned to its card).
- The check and the record happen in one step, so two payments sent at the same moment cannot both use the same room.
- The card and the assistant can see what is used and what is left, and when the oldest spending leaves the window.

## The rejection pause

Several proposals rejected by checks in a short time (look-alike addresses, amounts over the limit) suggest the model is being steered. After **3 rejected proposals within 10 minutes**, new proposals from the assistant stop until you resume them in the page ([pause.ts](../../../source/packages/core/controller/pause.ts); `[wallet.rejection_limit]` in ethps.toml).

## Card lifetime

A card can be approved for 5 minutes (`web.proposal_ttl_s = 300`). Its chat line counts down. After that it expires and has to be proposed again, so an old card cannot be approved against changed conditions.

## Blocked chats

After 10 blocked messages in one chat (a guardrail stopped it, or it waits on a flagged document), the page asks you to start a new chat (`chats.max_blocked_messages`).

## Automatic payments

Their own limits (hourly cap, the on-chain permission's amount per period) are in [ongoing permissions](../ongoing-permissions/README.md).

## Lock everything

Settings has a **Lock everything** button, shown first. With one wallet confirmation it sets every token approval back to 0, turns every permission off, and, if you give a backup address, moves your balances there, checked like any transfer. See the [panic button](../../features/automations/panic-button/README.md).

Back to [intent-and-signing](../README.md).
