# Network privacy

[docs](../../README.md) > [privacy](../README.md) > network

Hiding values from the model is one half. The other half is what outside services learn from the connection itself: your IP address, which address you look up, which requests belong together.

## The one setting

`LLM_PROXY_URL` in `.env` decides how ETHPS's own outgoing traffic leaves the computer: empty means directly, `socks5h://127.0.0.1:9050` means through Tor. It covers:

- the hosted model,
- the page's own chain requests (automatic payments, phone-wallet reads) through the chat server's relay,
- the light client's requests,
- Etherscan lookups,
- links the document reader opens, and its Safe Browsing check.

Only this setting decides the route. The HTTP clients ignore `HTTPS_PROXY`, `ALL_PROXY` and similar variables, so nothing in the shell can change it without you knowing ([egress.py](../../../source/packages/agent/agent_core/providers/egress.py)). Models on this computer never use the proxy.

MetaMask is a browser extension and cannot be told to use a proxy by a web page. For that there is `./ethps browser`, below.

## Pages

- [tor](tor/README.md): what goes through the proxy, what happens when it is down, separate circuits, the private browser window
- [light-client](light-client/README.md): Helios and the two-node check for payment reads
- [zkapi](zkapi/README.md): paying for a hosted model without an account, and where that unlinkability stops
- [lookups](lookups/README.md): Etherscan, history from your own node, Safe Browsing, the scam list

## No usage data

ETHPS sends no usage data anywhere. Two libraries would have: MetaMask's smart accounts kit reports every call to MetaMask's analytics, so ETHPS sends the permission request itself and uses only the kit's offline helpers ([advanced-permissions.ts](../../../source/packages/adapters/wallets/metamask/advanced-permissions.ts)). WalletConnect is started with `telemetryEnabled: false` ([walletconnect.ts](../../../source/packages/adapters/wallets/walletconnect/walletconnect.ts)).

## The page's own fence

The page's Content Security Policy allows scripts only from the page itself, and network requests only to the list built in [page-server.ts](../../../source/packages/shared/config/page-server.ts): the page itself, the chat server, the document reader, the control server, CoW's order book for limit orders, WalletConnect's relay when a phone wallet is set up, and a node on this computer (Anvil). The page reads the chain only through the chat server's relay, so no node sees your address from the page itself; anything that tries another address is refused by the browser. A new outside address needs a change there. The Helios worker enforces the same rule itself, because the CSP does not cover workers ([helios.worker.ts](../../../source/apps/web/src/providers/helios.worker.ts)).

Back to [privacy](../README.md).
