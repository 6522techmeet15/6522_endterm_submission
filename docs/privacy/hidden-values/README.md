# Hidden values

[docs](../../README.md) > [privacy](../README.md) > hidden-values

When the model is hosted, it never reads your private values. It reads placeholders, does its work with them, and the real values are put back only on your computer.

## Example

You type:

> pay rahul 0.05 eth for the dinner at 8pm, his number is 98xxxxxx10

A hosted model reads something like:

> pay <CONTACT_1> <AMT_1> eth for [REASON] at <TIME_1>, his number is [PHONE_NUMBER]

It calls `propose_transfer` with `{"recipient": "<CONTACT_1>", "amountEth": "<AMT_1>"}`. The chat server swaps the placeholders back before the call reaches the page, so the page and its checks see the real contact and amount. Your reply on screen shows the real values too.

## Two kinds of placeholder

| Kind | Examples | Put back? |
|---|---|---|
| Values the model has to use | `<CONTACT_n>` saved contact, `<PERSON_n>` another name, `<ENS_n>`, `<ADDRESS_n>`, `<AMT_n>` amount, `<TIME_n>`, `<TX_n>` transaction hash, `<ORDER_n>` limit order id | yes, in tool calls and in the reply |
| Values the model never needs | `[REASON]`, `[PHONE_NUMBER]`, `[EMAIL_ADDRESS]`, `[STREET_ADDRESS]`, `[FINANCIAL]` (bank and card numbers), `[URL]`, `[USERNAME]`, `[PRIVATE]` | no, they are gone for good |

The same value gets the same placeholder for the whole chat, and "0.05", "0.050" and ".05" are one value. A new message never changes an earlier label ([labels.py](../../../source/packages/agent/span_reader/labels.py)).

## How values are found

Four finders read each message. Where they overlap, the earlier one wins.

1. **ENS names**, by code.
2. **Wallet addresses**, by code.
3. **Saved contacts**, by code from your address book, with small typos allowed ("rahol" for Rahul) ([contacts.py](../../../source/packages/agent/span_reader/contacts.py)). A word several contacts share names none of them.
4. **The span tagger**, a small model we fine-tuned from `newmean-ai/pii-large`, for people, reasons, amounts, times, emails, phone numbers, street addresses, bank and card numbers, links and usernames. It runs on your computer in 0.01 to 0.02 s per message ([model.py](../../../source/packages/agent/span_reader/model.py)).

On top of that, **private words** you list in Settings (a family name, an employer, a city) are replaced with `[PRIVATE]` everywhere: messages, tool results, documents ([private_words_db.py](../../../source/packages/agent/private_words_db.py)).

## Doing maths without seeing numbers

The model cannot add or compare amounts it cannot see. So it writes a formula with placeholders, and the page works it out with `compute_amount`: "half of what I paid" becomes `<AMT_1> / 2`, and the result comes back as a new placeholder. To compare, it uses `min` and `max`. The assistant's skill file explains this to the model ([hidden_values.md](../../../source/packages/agent/sub_agents/wallet_assistant/skills/hidden_values.md)).

## Tool results and documents

Tool results are hidden the same way, but only the parts that identify you: your and other wallet addresses (public contracts stay), transaction hashes, order ids, contact and ENS names, and your amounts in every form (ETH, wei, USD, in sentences). Fees, prices and network names stay; a swap's rate is a market price, not your amount, so it stays too. A time you wrote stays hidden in every form it comes back in: 24-hour, ISO dates, "9pm" for "9 PM". A placeholder the model writes with a mistyped or missing closer (`<AMT_1`) is still put back. A document's text is labelled like one of your messages ([redaction.py](../../../source/packages/agent/span_reader/redaction.py)).

## Nothing is kept between requests

The page keeps the chat with real values. On every request the chat server labels the whole chat again, gets the same labels each time, and keeps nothing afterwards. If a chat moves from a local model to a hosted one, every earlier turn is labelled before the hosted model reads it.

## The intent judge too

The intent judge is a separate model call that checks you meant a payment ([intent layer](../../intent-and-signing/intent-layer/README.md)). With a hosted model it reads the same placeholders, and the payment is described with the same placeholders, so it can compare them without seeing the values ([intent_judge.py](../../../source/packages/agent/intent_judge.py)).

## What a miss costs

If the tagger misses a value, that value is visible to the hosted model. That is a privacy miss. It is not a wrong payment: the checks in the page use the real values and the user's own words. Measured misses are in [failure_analysis.md](../../failure_analysis.md).

Back to [privacy](../README.md).
