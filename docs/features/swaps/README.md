# Swaps

[docs](../../README.md) > [features](../README.md) > swaps

"Swap 0.1 ETH for USDC", "get me 50 USDC with ETH", "swap half my USDC to ETH".

| | Swap |
|---|---|
| **Model proposes** | `propose_swap` with the two assets and `amountIn` (spend exactly) or `amountOut` (receive exactly). `check_swap` previews without a card |
| **You approve** | a card with the on-chain quote, the least you receive (or most you pay) after the slippage limit, and the fee. For a token that Uniswap may not take yet, an exact approval is on the same card |
| **Wallet signs** | the swap through the app's Uniswap router, paid out to your own account; when needed, `approve(router, exact amount)` first, both in one bundle if the wallet can |
| **Leaves the computer** | the swap transaction(s); quote reads to your node |

## How it is kept safe

- **Only listed tokens and ETH.** The router, quoter and WETH addresses come from the app's config for the network ([networks.json](../../../source/packages/contracts/networks/networks.json)), never from the model.
- **Price from the chain.** The quote comes from Uniswap's own QuoterV2 contract, read through your node. The model never supplies a price. A swap check gives the rate as a price ("2950.12 USDC per ETH"), so the assistant can answer "what is the rate?" even with a hosted model, which sees your amounts only as placeholders.
- **Slippage limit**, 0.5% by default: the minimum output is the quote minus that, rounded down ([uniswap.ts](../../../source/packages/core/swap/uniswap.ts)).
- **Fair-price check:** refused if the pool's price is more than 2% from its 30-minute average, a sign someone is moving it. Measured in [swaps evaluation](../../attack-resistance/self-testing/swaps/README.md).
- **Checked again before sending**: a fresh quote must still meet the approved minimum.
- **Exact approvals only**: the router may take exactly this swap's amount, never unlimited.
- **Always to you**: there is no recipient field. ETH out is unwrapped to your own account.
- **Intent**: code checks the amount and the assets you named; an asset you left out is shown as the assistant's choice, with a warning line; the judge checks you asked for this swap in this direction ([intent layer](../../intent-and-signing/intent-layer/README.md)).

## Tools

`propose_swap`, `check_swap`, `get_balances`.

Back to [features](../README.md).
