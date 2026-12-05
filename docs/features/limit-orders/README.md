# Limit orders

[docs](../../README.md) > [features](../README.md) > limit-orders

"Sell 0.5 ETH for USDC at 4000 or better, valid for a week". Filled by CoW Protocol's solvers whenever the market gets there, before the expiry.

| | Limit order |
|---|---|
| **Model proposes** | `propose_limit_order` with the sell amount and the price, both written in digits in your own messages (or `percentFromMarket`). `list_limit_orders`, `propose_cancel_limit_order` |
| **You approve** | one card with every step: wrap ETH if selling ETH, an exact approval for CoW, the order, sending it to CoW. Values only in pasted text need a tick each |
| **Wallet signs** | an EIP-712 order signature (off chain), plus the wrap and approval transactions when needed |
| **Leaves the computer** | the signed order goes to CoW's public order book (on a local Anvil chain, a local stub). When filled, the settlement is on chain |

## What the order can and cannot do

Built by code from checked values, never from model text ([cow-order.ts](../../../source/packages/core/limit/cow-order.ts)):

- **Receiver is always you.** The app never lets an order pay anyone else.
- **Fee field is 0.** CoW takes its fee from the price improvement, never from the signed amounts.
- **All or nothing.** Partial fills are off.
- **`appData` is `{}`**: no app name, no note.
- **Expiry** from a fixed choice of an hour, a day, a week or 30 days at most.
- **Price checked against Uniswap** before the card is shown.

## Status and cancelling

`list_limit_orders` shows open, settling, filled, cancelled and expired orders. Status from CoW's order book is checked against the settlement contract on chain.

To cancel: **free** signs a cancellation request to CoW (no fee, but an order already being filled may still go through); **on chain** calls `invalidateOrder` on the settlement contract (final, costs a fee).

## Testing locally

`pnpm deploy:uniswap && pnpm deploy:cow && pnpm cow:stub` runs CoW's contracts and a local order book stub on Anvil (`--auto-fill` fills orders).

Back to [features](../README.md).
