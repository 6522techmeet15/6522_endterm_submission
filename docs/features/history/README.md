# History

[docs](../../README.md) > [features](../README.md) > history

| Ask | Tool | Source |
|---|---|---|
| "Show my recent activity", "did my payment go through?" | `get_recent_activity` | proposals made in this app, newest first, with state and transaction hash |
| "My transactions last month", "did Rahul pay me?", "fees spent", "biggest ETH payment" | `get_onchain_history` | Etherscan when `ETHERSCAN_API_KEY` is set, else your wallet's own node (recent blocks; the answer says what is missing) |

## How it stays honest and private

- **Code does the sums.** Totals per asset, fees paid, failed count and transactions by kind are worked out in code and returned with the matches. With a hosted model, amounts are placeholders the model cannot add anyway ([explorer.py](../../../source/packages/agent/server_common/explorer.py)).
- **Scam tokens left out.** Unlisted tokens are excluded unless asked for, then come only as `untrustedSymbol` with a warning. Address-poisoning sends fake transfers from look-alike addresses, so the assistant is told to run `check_address` before paying anyone it found in history.
- **Fixed queries.** The page can ask for history or an address profile, never a free Etherscan URL. Text from Etherscan is cut to plain identifiers.
- **Without Etherscan, no outside service** learns your address: history comes from the node your balances already come from ([node-history.ts](../../../source/packages/core/reads/node-history.ts)).

## Activity in Settings

Every transfer, swap and approval the assistant proposed, and what became of it, is kept in `general.db` for you to read. It is never sent to the model and never read back into a decision.

Back to [features](../README.md).
