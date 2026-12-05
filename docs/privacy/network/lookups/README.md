# Outside lookups

[docs](../../../README.md) > [privacy](../../README.md) > [network](../README.md) > lookups

Some answers need data from outside your computer. Each lookup below is optional or has a private alternative.

## On-chain history: Etherscan or your own node

"What did I send last month?" needs history beyond this session.

- **With `ETHERSCAN_API_KEY`**: the chat server asks Etherscan one of two fixed queries, history or address profile, never a free URL ([explorer.py](../../../../source/packages/agent/server_common/explorer.py)). The key stays on your computer; the page never sees it. The request goes through the proxy when one is set, and is not sent at all if the proxy is down. Etherscan still learns which addresses are looked up, tied to the key.
- **Without a key**: history comes from your wallet's own node, the one your balances already come from, so no other service learns your address ([node-history.ts](../../../../source/packages/core/reads/node-history.ts)). It covers recent blocks, and the answer says what is missing.

Either way, totals are worked out by code, because a hosted model sees amounts only as placeholders. Tokens not on the trusted list are left out unless asked for, since scam tokens copy real names and address-poisoning sends fake transfers from look-alike addresses. Text from Etherscan, such as contract names, is cut to a plain identifier.

## Prices and names: read from the chain

- **ETH/USD** for "pay $10 to Rahul" comes only from the Chainlink feed, read with `eth_call` through the node you already use. No price API is called ([eth-usd.ts](../../../../source/packages/core/pricing/eth-usd.ts)).
- **ENS names** like `alice.eth` are read from the ENS registry the same way. No ENS API is called, and only `.eth` names count, so a web address is never read as a recipient ([ens.ts](../../../../source/packages/core/ens/ens.ts)).
- **Network fees** come from your node's `eth_feeHistory` ([advice.ts](../../../../source/packages/core/fees/advice.ts)).

## Links you type

- **Scam list**: ScamSniffer's public list of crypto phishing sites is downloaded whole, at most once a day, through the proxy when set. Nobody learns which link you check ([scam_list.py](../../../../source/packages/security/document_reader/reader/links/scam_list.py)).
- **Google Safe Browsing**, only with `SAFE_BROWSING_API_KEY`: only the URL you typed and the one it finally redirected to are sent. Links inside documents are never sent and never opened ([reputation.py](../../../../source/packages/security/document_reader/reader/links/reputation.py)).
- **The page itself** is fetched by the document reader through the proxy. Links to local names and private network addresses are refused ([network_guard.py](../../../../source/packages/security/document_reader/reader/links/network_guard.py)).

Back to [network](../README.md).
