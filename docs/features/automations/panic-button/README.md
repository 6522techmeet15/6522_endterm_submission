# Panic button

[docs](../../../README.md) > [features](../../README.md) > [automations](../README.md) > panic-button

If your wallet or a site you used may be compromised: one confirmation shuts every door at once.

| | Panic button |
|---|---|
| **Model proposes** | `propose_panic_button`, or you press **Lock everything** in Settings (shown first, so it can be found in a hurry) |
| **You approve** | a card with what it will close, then MetaMask's own screen |
| **Wallet signs** | one bundle: every live token approval set to 0, every live permission turned off, and, from Settings with a backup address, your balances moved there, checked like any transfer |
| **Leaves the computer** | one transaction |

It needs a wallet that can send several calls together (MetaMask can). Moving balances to a backup address is only in Settings, never from the assistant.

To close just one: `propose_revoke` (one token approval to 0) or `propose_revoke_permission` (one permission off).

Back to [automations](../README.md).
