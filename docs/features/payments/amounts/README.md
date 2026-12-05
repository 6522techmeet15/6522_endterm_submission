# Amounts

[docs](../../../README.md) > [features](../../README.md) > [payments](../README.md) > amounts

| You write | How the amount is made |
|---|---|
| "0.05 ETH", "10 USDC" | read exactly as written. The model copies the amount with its unit into one `amount` field, and code reads the unit ([amount-as-written.ts](../../../../source/packages/core/tools/amount-as-written.ts)). An amount counts only next to its asset |
| "0,055" | unclear: 0.055 or 55? The page asks with buttons. "0,5" is a decimal, "1,055" and "1,00,000" are thousands |
| "$10", "10 dollars", "10 US dollars", "10 bucks" | the model passes the dollars only. Code reads the ETH/USD price from the Chainlink feed, converts, rounds up to the next wei, and the card shows the price. At approval the price must still hold ([usd.ts](../../../../source/packages/core/intent/layer/usd.ts)) |
| "half of 0.2 ETH", "10 times 0.0003", "15% of my USDC" | the model writes a formula for `compute_amount`, or as the amount itself ("0.2 / 2 ETH"); code does the maths, exactly or not at all. Dollar results are cut to whole cents. The card shows the formula and its result with a tick ([formula.ts](../../../../source/packages/core/intent/layer/formula.ts)) |
| "all my ETH" | `wholeBalance: true`. Code reads the balance, keeps back the fee and anything waiting payments will spend. Only your typed words can ask for a whole balance ([whole-balance.ts](../../../../source/packages/core/intent/layer/whole-balance.ts)) |
| "100 INR", "50 Canadian dollars" | another currency is never paid as dollars, ETH or a token. The card asks for the amount in US dollars or ETH, or for the exchange rate |
| "some ETH", "send ETH to Asha" | no number: the page asks how much |
| "same as last time" | the message changes its own meaning, so code stops vouching: both values need your tick |

A number with no currency is never dollars. The model never supplies a price, a balance or the result of arithmetic.

## Limits

Every amount is checked against the per-payment limit (1 ETH by default), the token's cap and your daily and weekly budgets. See [limits and budgets](../../../intent-and-signing/limits-and-budgets/README.md).

Back to [payments](../README.md).
