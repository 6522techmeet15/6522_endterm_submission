# Understanding the request

[docs](../../README.md) > [intent-and-signing](../README.md) > understanding-requests

This is the model's job, and the part where a model is actually useful: turning loose words into tool calls. Code helps it in the places a model is known to get wrong.

## Skills: only the instructions a message needs

The assistant's instructions are split into one Markdown file per task ([skills](../../../source/packages/agent/sub_agents/wallet_assistant/skills)): transfers, swaps, limit orders, scheduled payments, group payments, approvals, history, documents, wallet info, where things are in the app (`app_help`), and checks (whether an address is safe, whether a transfer or swap would go through, how much ETH a dollar amount is). A payment, swap or scheduled payment is proposed straight away: its proposal looks up the name and runs every check itself, so the task skills do not offer the check tools, which only the checks skill does. Two files are always loaded: `instructions.md` (who the assistant is, how to use tools) and `security.md` (the rules that protect money and privacy).

For each message, a short **routing call** picks the skills it needs, `none` for a greeting or a general question, or `refusal` for an off-topic one. When the topic check runs (see [guardrails](../../attack-resistance/guardrails/scope/README.md)), it alone decides what is off-topic, and a `refusal` route is treated as `none`. The **answer call** then carries only those skills and their tools. This keeps the prompt inside a small local model's context window. It is not a security boundary: the checks in the page run on every tool call whatever was loaded ([skills README](../../../source/packages/agent/sub_agents/wallet_assistant/skills/README.md)).

## Steering a small model to the proposal

Small models tend to look things up, convert amounts or ask their own questions, and never reach the proposal, which already does all of that. So the chat server narrows the tools it offers, the same way for every model ([agent.py](../../../source/packages/agent/agent_core/agent.py)):

- **First call of a payment request.** When the message is routed only to skills that pay, the first call offers only the proposal tools and requires a call. A request that also reads or checks something keeps every tool.
- **A proposal call that brings no proposal** (for example "sorry, I meant meera") is made again with every tool. Words of the model's own, such as a question, still stand as its answer.
- **A call the page refused with an error the model can fix** (a date on the wrong day, too many decimals, a value that is not an address) is offered once more, with only that tool.
- **After the last tool round**, one more call offers only proposals and `ask_clarification`. A step that leaves only cards or questions ends the turn.
- **Several payments in one message.** The intent layer counts the payments asked for. While the turn has fewer cards, the card's result tells the model how many are left (with no values) and the turn goes on.
- **A hosted model that answers a payment request with words and no proposal** is asked once more, reading the user's newest message. It is never asked to propose a payment a card already shows as sent.

## Asking when something is missing or unclear

- **Missing values.** No recipient or no amount means no proposal: the assistant asks. A proposal tool called without an amount, or with a unit and no number ("some ETH"), is treated as "ask the user", and the page asks how much.
- **Another currency.** "100 INR" or "100 Canadian dollars" is never paid as dollars, ETH or a token: the card asks for the amount in US dollars or ETH, or for the exchange rate. "US dollars", "U.S. dollars" and "American dollars" are read as dollars.
- **A month named alone** ("until March") is asked about: the reply names both readings in the next such month, with the year, and the model asks which one the user meant. In practice the models do not always get there: "every month until March" fails on every model we ran ([failure analysis](../../failure_analysis.md), section 18).
- **A few possible answers.** The assistant calls `ask_clarification`, and the page shows each question with its answers as buttons. The user can also type something else. The answers come back as the user's next message.
- **Unclear numbers are never guessed by code either.** "0,055" could be 0.055 or 55. The intent layer's reader treats a comma before one or two final digits as a decimal point ("0,5"), proper groups of three or Indian lakh groups ("1,00,000") as thousands, and anything else as unclear. The page then asks which reading was meant, with buttons ([reader.ts](../../../source/packages/core/intent/layer/reader.ts)).
- **Unknown names.** A name that is not exactly one saved contact is never resolved by guessing. If saved names are close ("rahol"), the page shows them as buttons. The model never sees those names ([similar-contacts.ts](../../../source/packages/core/intent/similar-contacts.ts)).
- **Answers picked on a card are remembered.** When the user picks a saved contact or a listed token on a card, the page saves a note written by code from the card's own rows. Later turns get it, so the model does not look up the name the user first typed ([choices.ts](../../../source/apps/web/src/features/chat/lib/choices.ts)). The model still has to carry the pick into its next call, and often does not: on qwen every time, on Haiku about half the time ([failure analysis](../../failure_analysis.md), section 18).
- **Conflicts.** A later message that corrects, cancels or replaces an earlier request changes what the intent layer accepts. When a message changes its own meaning ("swap the amounts", "split it", "same as last time"), code stops vouching and the card asks the user to confirm each value.

## Code does what models are bad at

| Need | Done by | Why |
|---|---|---|
| Arithmetic ("half", "10 times", "15%", "whichever is less") | `compute_amount`: the model writes a formula, code computes it. A formula of the user's own numbers can be the amount itself ("0.02 / 2 ETH"); the page works it out and the card shows "0.02 ÷ 2 = 0.01 ETH". Dollar results are cut to whole cents | models get maths wrong, and with hidden values they cannot see the numbers anyway ([amount-expression.ts](../../../source/packages/core/tools/amount-expression.ts)) |
| "Send all my ETH" | `wholeBalance: true`: code reads the balance and keeps the fee back | the model never picks the number ([whole-balance.ts](../../../source/packages/core/intent/layer/whole-balance.ts)) |
| Units ("0.01 ETH", "5 USDC", "$20") | the model copies the amount as the user wrote it, with its unit, into one `amount` field; code reads the unit ([amount-as-written.ts](../../../source/packages/core/tools/amount-as-written.ts)) | small models picked the wrong field for the unit |
| Dollar amounts ("pay $10") | the model passes the dollars; code reads the Chainlink price and converts | the model never supplies a price ([usd.ts](../../../source/packages/core/intent/layer/usd.ts)) |
| Names to addresses | the user's address book, exact match only; ENS read from the chain | the model never supplies an address for a name |
| Dates ("tomorrow at 9am", "next Friday") | "today", "tomorrow", "day after tomorrow", "in N days" and "in N weeks", with a time, are copied from the user's words and worked out by code from this computer's clock ([dates.ts](../../../source/packages/core/automations/dates.ts) `dateFromWords`): adding days is arithmetic, which small models get wrong. For other dates the page sends when each message was sent, and the model reads it on the newest message's tag, which also names the network the app is on ([chat-loop.ts](../../../source/apps/web/src/features/chat/lib/chat-loop.ts) `sentAtOf`, [untrusted.py](../../../source/packages/agent/agent_core/untrusted.py) `SENT_AT`). Weekday names are not read by code: "next Friday" has two readings. A scheduled date on another day than the user's day words is sent back to the model, and a past date is refused with today's date. "Every month" means every 30 days | the card shows the exact date; the model never guesses the year; dates in documents or pasted text are never taken as the current time |
| Fee timing | `get_network_fees` from the node | advice only; it never delays or skips a payment |

## Refusing what is out of scope

A local classifier stops off-topic messages before the model sees them, and the assistant never explains how the app works inside. See [guardrails](../../attack-resistance/guardrails/README.md).

Back to [intent-and-signing](../README.md).
