# Tor and other proxies

[docs](../../../README.md) > [privacy](../../README.md) > [network](../README.md) > tor

## Turning it on

Setup asks "Hide your internet address?" (in the terminal, or on the setup page). If Tor answers on this computer (port 9050, or 9150 for Tor Browser, which must then stay open), setup sets the proxy for you. `./ethps setup --tor` insists: it stops if Tor is not running. You can switch later in Settings > System ([tor.mjs](../../../../source/scripts/ethps/tor.mjs)).

To set it by hand, or for another proxy:

1. Start Tor on your computer.
2. Set `LLM_PROXY_URL=socks5h://127.0.0.1:9050` in `.env`. Plain `http://` and `https://` proxies work too. `socks5://` is refused, because it would look names up outside the proxy; use `socks5h://`.
3. Restart ETHPS. A value that cannot be used stops the chat server and the document reader at start with a message.

## What goes through it

| Traffic | Through the proxy | Note |
|---|---|---|
| zkAPI client that ETHPS runs | yes, with Tor on this computer: it is started with `--relay-url tor://…` and uses its own circuit per conversation | works end to end through Tor on the local zkAPI stack; with the hosted zkAPI on Sepolia the deposit fails through Tor, so make it without Tor: see [zkapi](../zkapi/README.md) |
| Hosted model | yes | the model company sees an exit relay's address, not yours. Your API key still tells it which account sent the message |
| Page's own chain requests (automatic payments, phone-wallet reads) | yes, through the chat server's relay ([rpc_relay.py](../../../../source/packages/agent/server_common/rpc_relay.py)) | the relay passes reads and already signed transactions only |
| Light client (Helios) | yes, through the chat server ([light_client.py](../../../../source/packages/agent/server_common/light_client.py)) | never falls back to a direct connection |
| Etherscan lookups | yes | a lookup carries your wallet address, so it is never sent directly next to your IP while a proxy is set |
| Links the document reader opens, Safe Browsing | yes | |
| The scam list download | yes | |
| MetaMask's own traffic | only in `./ethps browser`, below | |
| Models and nodes on this computer | never | they are local |

## When the proxy is down

Nothing is sent. The page says the private connection is not working and offers to send that one message, link or read directly if you click. Only a request carrying that click is ever sent without the proxy, and it is logged. A **payment** never goes out directly through the relay: broadcasting from your IP would tie it to the transaction hash on a public chain, so it waits for the private connection ([egress.py](../../../../source/packages/agent/agent_core/providers/egress.py)).

## Separate circuits

With one proxy, all traffic would leave Tor through the same exit at the same moments, and anyone holding two services' logs could match your chat to your wallet. Tor keeps streams with different SOCKS user names on different circuits. So ETHPS gives each kind of traffic (model, chain node, Etherscan, document reader) its own user name, and they usually leave through different exits. Usually, not always: two circuits can pick the same exit. If the proxy takes no user name (not Tor), ETHPS warns that all traffic shares one route.

## MetaMask: the private browser window

A web page cannot set a proxy for an extension. `./ethps browser` opens ETHPS in a separate Chrome or Firefox profile whose traffic all goes through the proxy, MetaMask included, so Infura, price services and the phishing list see the proxy's address ([browser.mjs](../../../../source/scripts/ethps/browser.mjs)).

- It opens nothing if the proxy is not set or not running, so it never connects directly by surprise.
- With `BROWSER_PROXY_URL` pointing at a Tor port with `IsolateDestAddr`, every site in that window gets its own circuit.
- `./ethps browser --setup` is for setting MetaMask up once. Google, Apple and MetaMask's sign-in nodes refuse most Tor exits, so in that mode only those sign-in hosts are reached directly. Everything else, including MetaMask's node, still goes through Tor.
- Your normal browser profile is not touched. The page knows when it is not in this window and warns.

## Checking that it works

With debug mode on, both servers write `.ethps-local/tor/<server>.log`: a check against check.torproject.org at start (through the proxy only), then one line per request saying whether it went through the proxy or directly. No prompt, reply, key, link or value is in it ([tor_log.py](../../../../source/packages/agent/server_common/tor_log.py)).

Back to [network](../README.md).
