# Wallets

[docs](../../README.md) > [user-control](../README.md) > wallets

ETHPS does not have its own wallet and never holds a key. It connects to the wallet you already use, and that wallet signs.

## Supported wallets

| Wallet | How it connects | What works |
|---|---|---|
| MetaMask in the browser | EIP-1193 / EIP-6963 | everything: transfers, swaps, limit orders, groups in one transaction, ERC-7715 permissions (scheduled, recurring, automatic payments), the EIP-7702 smart account upgrade |
| Another browser wallet | EIP-1193 / EIP-6963 (each installed wallet announces itself, so you pick one even with several installed) | transfers, swaps, limit orders; grouped payments when the wallet supports EIP-5792 |
| A phone wallet (MetaMask Mobile or any WalletConnect wallet) | WalletConnect QR code, with the project ID in `wallet.walletconnect_project_id` (one is set by default) | the methods the phone wallet approved in its session |

What a wallet can do is worked out without asking you ([wallet-support.ts](../../../source/packages/adapters/wallets/browser/wallet-support.ts)). If something is unknown, ETHPS tries it and, if the wallet refuses, says what to do instead. ERC-7715 permissions are MetaMask only, so the assistant is told not to propose them with another wallet.

Every check is the same whichever wallet signs: the page keeps one provider object and only its source changes ([switchable-provider.ts](../../../source/packages/adapters/wallets/browser/switchable-provider.ts)). Switching account or wallet cancels the cards made for the old account.

## What the wallet sees and does

- It gets one transaction (or one permission, or one order to sign) at a time, after you pressed Proceed on the ETHPS card.
- It shows its own confirmation screen. You can still reject there, and nothing is sent.
- After it sends, ETHPS reads the transaction back and compares sender, recipient, amount, data and chain with what you approved. A difference shows a warning at once ([sending.ts](../../../source/packages/core/controller/sending.ts)).

## Your key never reaches ETHPS

Not the page, not the chat server, not the model. If you type or paste a seed phrase or private key, the page blocks the message before it is saved or sent ([secrets](../../privacy/secrets/README.md)), and the assistant is told to warn that anyone asking for one is a scammer.

The only key ETHPS ever makes is the optional session key for automatic payments, kept by the chat server on your computer. It holds a little ETH for gas, and it can only spend inside a permission you signed in MetaMask ([ongoing permissions](../../intent-and-signing/ongoing-permissions/README.md)).

## Without the assistant

The **Direct** form sends, swaps or places a limit order without the model. It uses the same checks and the same approval card ([direct](../../features/direct/README.md)). So you can always use the wallet through ETHPS even with no model running.

Back to [user-control](../README.md).
