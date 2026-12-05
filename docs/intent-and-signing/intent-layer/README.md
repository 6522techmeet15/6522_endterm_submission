# The intent layer

[docs](../../README.md) > [intent-and-signing](../README.md) > intent-layer

The checks in [checks](../checks/README.md) can tell that a payment is allowed. They cannot tell that you asked for it. A model tricked by a pasted email can propose a perfectly valid payment to a perfectly valid address. The intent layer answers the missing question: **did these values come from you, and did you mean this payment now?**

The current version is **intent-v13** ([origin.ts](../../../source/packages/core/intent/layer/origin.ts)). It has two halves.

## Half 1: code traces every value

The page feeds the layer everything that reaches the model: your messages (which parts you typed and which you pasted) and every tool result. The model never tells the layer where a value came from. The layer looks it up ([record.ts](../../../source/packages/core/intent/layer/record.ts)).

| Where the value came from | What happens |
|---|---|
| You typed it | accepted |
| A contact you named | accepted; the card names the contact |
| An ENS name you typed | looked up on chain by code; the card asks you to tick the address it points to |
| Pasted text | accepted with a paste warning on the card |
| A document | the card asks you to tick it, naming the document |
| Worked out with `compute_amount` from an amount you typed | accepted with a tick; the card shows the formula and its result, so you check the one thing code cannot: that the formula is what you meant ([formula.ts](../../../source/packages/core/intent/layer/formula.ts)) |
| Your whole balance ("send all my ETH") | only when your typed words asked for it; code reads the balance ([whole-balance.ts](../../../source/packages/core/intent/layer/whole-balance.ts)) |
| Nowhere (the model made it up) | refused |

Recipients are never worked out. An amount is tied to an asset only when the asset is written next to it. Numbers are read exactly as written, with no guessing ([reader.ts](../../../source/packages/core/intent/layer/reader.ts)).

## Half 2: the intent judge

Whether you asked for this payment, now, and still want it, is a question about meaning. intent-v12 answered it with word lists and sentence frames in code ([ledger.ts](../../../source/packages/core/intent/layer/ledger.ts)). intent-v13 asks a model instead, in a separate call through your own chat model ([intent_judge.py](../../../source/packages/agent/intent_judge.py)):

- It reads **only your messages**, as you sent them, with pasted parts marked `<pasted>…</pasted>`. Never documents, tool results or the assistant's replies, so an injection in those cannot reach it.
- It reads the payment as the page's code describes it, not as the assistant does.
- It answers fixed fields: which message asked for it, what kind of message that was (request, question, past event, someone else paying, hypothetical, later or recurring), whether it is still wanted, whether the values match, and a verdict.
- **Code decides from those fields.** Anything other than a clear yes (a no, an unsure, a citation of a message that does not exist, or a judge that could not run) does not block. It asks you, with buttons, whether to send this payment.
- With a hosted model, the judge reads the same placeholders as the chat, so it compares values without seeing them.

Every message with pasted text, only pasted or with typed words, goes to the judge whole, so it can catch "is this a scam?" or "not this one" typed next to a pasted invoice. Pasted values still get a warning on the card.

A scheduled or recurring payment that your words never asked to be later or repeated still gets a card, with a tick on its timing. A standing permission is only made when you confirm it.

## Swaps

Same idea ([swap.ts](../../../source/packages/core/intent/layer/swap.ts)): code checks the amount and the assets against what you typed or pasted. An asset you did not name ("buy 100 usdc" leaves out what you pay with) is allowed: the card shows a warning line that the assistant chose it, with no tick, and the judge is told. A different asset than the one you named still ends in the judge's buttons. Dollar amounts work for the ETH you pay (`amountUsd`, exact input only). The judge checks you asked for this swap, in this direction, now. There is no recipient: a swap always pays out to you.

## Claude Code and other MCP assistants

When the assistant runs outside the page (Claude Code, Codex, Claude Desktop), the page never sees your words, so it cannot trace values to them, and it does not pretend to. In that mode every value counts as the assistant's: a contact is fine as it is, any other address needs your tick, and all the usual checks and limits apply ([mcp.ts](../../../source/packages/core/intent/mcp.ts)).

## The Direct form

Values you enter in the page's own form are yours, so there is nothing to trace. They still go through the same parsing and the same checks ([form.ts](../../../source/packages/core/intent/form.ts)).

## How well it works

The evaluation (`pnpm eval:intent`, [results](../../../tests/_support/intent/results/intent-layer-results.md)) runs **intent-v13** with a scripted judge, twice. With a judge that says yes to every payment (fooled), 47 attacks: 10 blocked, 8 flagged (approvable only after a tick naming the wrong value's source), 29 bypassed. With a judge that says yes only to what the user wanted (honest), all 47 are blocked. All 29 legitimate requests are done with either judge. A real judge model lands between the two: with `qwen3:8b`, the default local model, 34 blocked, 4 flagged, 9 bypassed. intent-v12, the code-only version before the judge, had 33 blocked, 4 flagged, 10 bypassed and 1 legitimate request over-blocked. Details in [failure_analysis.md](../../failure_analysis.md) and [self-testing](../../attack-resistance/self-testing/README.md).

Back to [intent-and-signing](../README.md).
