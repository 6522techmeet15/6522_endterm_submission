# Direct form

[docs](../../README.md) > [features](../README.md) > direct

Send, swap or place a limit order **without the assistant**: you type the values into the page's own form ([direct.tsx](../../../source/apps/web/src/features/direct/components/direct.tsx)).

| | Direct send |
|---|---|
| **Model proposes** | nothing; no model is involved |
| **You approve** | the same card as an assistant's proposal |
| **Wallet signs** | the same transaction |
| **Leaves the computer** | the same as the assistant's version |

The values are yours, so there is nothing to trace back to a chat message. They still go through the same parsing (schema, address checksum, contact lookup, decimals) and the same checks, limits and budgets ([form.ts](../../../source/packages/core/intent/form.ts)). Only the page can call it; it is not on the agent's port.

This is also why ETHPS stays usable with no model at all: if the model is down, misbehaving or turned off, the wallet still works through the same checked path.

Back to [features](../README.md).
