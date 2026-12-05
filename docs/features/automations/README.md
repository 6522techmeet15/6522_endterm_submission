# Automations

[docs](../../README.md) > [features](../README.md) > automations

Payments that happen later, repeatedly, or without a click, and the tools to take every permission back. They use MetaMask's ERC-7715 permissions and smart account, so they need MetaMask in this browser. How they are limited is in [ongoing permissions](../../intent-and-signing/ongoing-permissions/README.md).

## Pages

- [scheduled-and-recurring](scheduled-and-recurring/README.md): pay once on a date, or every day, week or N days until an end date
- [automatic-payments](automatic-payments/README.md): pay your contacts without a click, inside a limit you granted
- [smart-account](smart-account/README.md): the EIP-7702 upgrade these need
- [panic-button](panic-button/README.md): every approval and permission off in one transaction

## Tools

`propose_scheduled_payment`, `propose_recurring_payment`, `list_permissions`, `propose_revoke_permission`, `propose_panic_button`, `get_smart_account_status`, `propose_smart_account_upgrade`, `get_wallet_request_status`.

Each returns a card. You press Open on the card and approve on MetaMask's own screen. The assistant reports something as done only after `get_wallet_request_status` says so.

Back to [features](../README.md).
