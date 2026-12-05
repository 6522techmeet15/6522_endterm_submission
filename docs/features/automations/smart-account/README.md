# Smart account

[docs](../../../README.md) > [features](../../README.md) > [automations](../README.md) > smart-account

Scheduled, recurring, stream, budget and spend-limit permissions need MetaMask's smart account (EIP-7702). `get_smart_account_status` tells whether the account is plain, already a MetaMask smart account, delegated elsewhere, or a contract, and whether MetaMask can send several calls together.

| | Upgrade |
|---|---|
| **Model proposes** | `propose_smart_account_upgrade`, only when you ask to upgrade. A permission card that needs it offers the upgrade with its own button instead |
| **You approve** | the card, then MetaMask's own upgrade screen |
| **Wallet signs** | an EIP-7702 delegation of your account to MetaMask's smart account code |
| **Leaves the computer** | one upgrade transaction |

Your address and balances stay the same, and you can switch back in MetaMask. ETHPS sends nothing that needs the smart account before the account is one.

`check_address` and `get_wallet_info` also warn when an account (yours or a recipient) has an EIP-7702 delegation to code other than MetaMask's.

Back to [automations](../README.md).
