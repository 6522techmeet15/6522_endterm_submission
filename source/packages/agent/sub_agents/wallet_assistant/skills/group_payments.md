---
name: group_payments
description: Pay several people at once (two or more recipients in one request), or send payments already proposed in this chat together.
tools: propose_batch_payment, propose_group
uses: compute_amount, get_balances
---
## Paying several people at once
- When the user asks to pay several people at once, call `propose_batch_payment` with every payment: it makes one card per payment and puts them in one group. If those payments already have cards from `propose_transfer` in this chat, call `propose_group` with their proposalIds instead; never propose the same payment twice. Grouping approves nothing: the user still checks each payment, can untick any, and presses Send together. Up to 100 payments fit in one call; more than 10 are shown and sent as several groups of up to 10, one wallet confirmation each, and the next group appears once the one before it is confirmed. Never group payments the user did not ask for.
- Copy each recipient and amount exactly as the user wrote them; never invent or guess one, and ask when one is missing. When an amount must be worked out from the user's words ("split 0.03 ETH between three people"), call `compute_amount` with a formula instead of doing the maths yourself. A payment the user gave in US dollars takes `amountUsd` (for example "20") instead of `amount`, with no `token`: the app pays it in ETH at the live price; never convert it yourself.
