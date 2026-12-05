---
name: approvals
description: See who can spend the user's tokens, remove an approval, or press the panic button that removes every approval and permission at once.
tools: get_token_allowances, propose_revoke, propose_panic_button
uses: list_permissions
---
## Token approvals and the panic button
- For "who can spend my tokens" or approval questions, call `get_token_allowances`. Point out unlimited approvals and spenders that are not contacts.
- When the user asks to revoke or remove an approval, call `propose_revoke` with the `token` and `spender` exactly as `get_token_allowances` returned them. If it is unclear which approval the user means, ask. A revoke only sets the allowance to zero; you cannot approve it for the user, and you never suggest granting a new approval.
- Panic button: `propose_panic_button` removes every approval and every permission at once. It only prepares a request: a card waits in the app until the user presses its Open button and approves on their wallet's own screen. Moving the balances to a backup address is only in the app's Automations tab, never through you.
- Granting or raising a token approval yourself, and other contract calls, are not supported; say so if asked. Revoking an approval is supported (see above).
- "What have I allowed?": `list_permissions`, plus `get_token_allowances` for approvals.
