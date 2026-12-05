# What goes public

[docs](../../README.md) > [privacy](../README.md) > public-data

Ethereum transactions are public by design. ETHPS cannot hide what a transaction is, but it makes sure nothing extra rides along: no reason, no contact name, no chat text, no app tag.

## Per task

| Task | What becomes public | What ETHPS keeps out |
|---|---|---|
| ETH transfer | your address, the recipient, the amount, the fee, the time | the transaction's data field is empty: no memo, no reason, no name |
| Token transfer | the same, plus the token. The call is the standard `transfer(to, amount)` | nothing else in the call data ([transaction.ts](../../../source/packages/core/transaction/transaction.ts)) |
| Payment to an ENS name | the resolved address, as above | the name itself is not in the transaction. The lookup is an `eth_call` to your node |
| Dollar payment | an ETH transfer, as above | the dollar amount and the price used stay in the page |
| Several payments at once | **one** transaction from your account that pays every recipient | nothing extra. But note: one transaction links all its recipients to each other. Separate payments do not |
| Swap (Uniswap) | your address, the tokens, the amounts, the router; an exact token approval first when needed | the output always goes to your own account, never a third party |
| Limit order (CoW) | the signed order in CoW's public order book before it fills (sell and buy token, amounts, expiry, your address), then the settlement on chain | the order's `appData` is always the empty JSON object `{}`, so it carries no app name or note ([cow.ts](../../../source/packages/shared/config/cow.ts)). The receiver is always you, and the fee field is always 0 |
| Revoke a token approval | `approve(spender, 0)` | nothing else |
| Scheduled or recurring payment | granting it: a signature in MetaMask, nothing on chain (a plain account first needs the smart account upgrade, which is a transaction). Each payment: the transfer, plus the signed permission's terms (recipient, amount per period, dates) when it is redeemed. An ETH payment inside a spend limit is signed by the session key, with nothing on chain until it is paid; each payment then also reveals its own terms | the reason and the schedule's title stay in the page |
| Claim link | a link that holds the signed permission and its terms, in the URL fragment, which browsers never send to a server ([claim-link.ts](../../../source/packages/core/automations/claim-link.ts)) | no key. Anyone with the link can only pay the named recipient what is due |
| Smart account upgrade (EIP-7702) | an upgrade transaction; your account then shows MetaMask's delegation | nothing else |
| Panic button | one transaction that sets every live approval to 0 and turns off every live permission | nothing else |

## Linking your IP to your transaction

The node that broadcasts a transaction sees the IP it came from. MetaMask sends through its own node; to hide your IP from it, use the [private browser window](../network/tor/README.md#metamask-the-private-browser-window). Payments the page sends itself (automatic payments) go through the chat server's relay and, when a proxy is set, **only** through the proxy: they wait rather than go out directly.

Back to [privacy](../README.md).
