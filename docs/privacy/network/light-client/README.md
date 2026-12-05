# Light client and the two-node check

[docs](../../../README.md) > [privacy](../../README.md) > [network](../README.md) > light-client

## The problem

Payment checks depend on chain reads: your balance, whether an address is a contract, what an ENS name points to, the ETH/USD price. If the one node you use lies, it can make a bad payment look fine. Asking a second, independent node fixes that, but a second node is one more party that sees your reads.

## What ETHPS does

The reads a payment depends on (`eth_call`, `eth_getCode`, `eth_getBalance`) go to **two nodes at the same block**, and both must agree ([cross-checked.ts](../../../../source/packages/adapters/wallets/browser/cross-checked.ts)). If they disagree, the check that asked fails and the payment is stopped with `RPC_DISAGREE`. Everything else (fees, signing, sending) goes to the wallet's node only.

The second node is **Helios**, a light client in WebAssembly that runs in the page in its own worker thread. It verifies block headers with the sync committee's signatures and checks every answer with Merkle proofs, so it does not have to trust the node it reads from. Until Helios has synced (about 30 s on Sepolia), or for a read it cannot answer, the second answer comes from the chat server's relay.

## Privacy

Helios cannot choose a proxy from a web page, so it talks only to the chat server's `/light/` routes, which pass its requests on through `LLM_PROXY_URL`. Unlike the general relay, it never falls back to a direct connection: with a proxy set, the light client nodes never see your address. The relay adds no trust either, because Helios checks every answer itself ([light_client.py](../../../../source/packages/agent/server_common/light_client.py)).

## Seeing it

The debug **Network** tab shows whether Helios runs, the block it verified, and for each checked read: which second node answered and whether it was settled by a valid proof, by matching answers, or blocked ([chain-checks.ts](../../../../source/apps/web/src/lib/chain-checks.ts)).

## Limits

A phone wallet already reads through the relay, so the relay cannot be its second node. Until Helios is ready, or when Helios cannot answer a read and the relay does, such a read is shown as "not checked", because comparing a node with itself proves nothing.

Back to [network](../README.md).
