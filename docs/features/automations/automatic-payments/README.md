# Automatic payments

[docs](../../../README.md) > [features](../../README.md) > [automations](../README.md) > automatic-payments

"Pay my contacts without asking", for small payments you make all the time. **Off by default.**

| | Automatic payment |
|---|---|
| **Setup** | Settings > Pay my contacts without asking: turn it on, grant a spend-limit permission in MetaMask (amount per period, recipients, end date), and top up the session key with a little ETH for gas |
| **Model proposes** | an ordinary `propose_transfer` |
| **You approve** | nothing, if every rule holds. Otherwise it becomes a normal card |
| **Signed by** | the session key on your computer, redeeming your permission |
| **Leaves the computer** | the transaction, sent through the chat server's relay (through Tor when set; it waits rather than going out directly) |

## When it pays without asking

Only a transfer of ETH or a listed token, to one of your contacts, with an amount you typed and a contact you named, in a chat that has read no document, web page or pasted text and has had fewer than 3 refusals, at most 5 an hour, inside the permission's limits, with MetaMask's contracts at their pinned code. Every normal check and the intent layer run again first. The same payment (recipient, asset and amount) is paid automatically only once per chat. Before signing, the card shows for 10 seconds with **Don't send**, so you can stop it. Full list: [ongoing permissions](../../../intent-and-signing/ongoing-permissions/README.md).

When an automatic-payment rule fails, nothing is refused: you get a normal card. When a normal check against live state, or your daily or weekly budget, fails right before paying, the payment is cancelled and nothing is sent.

## Why it is safe enough to offer

The session key can only spend inside the permission you signed, and MetaMask's contracts enforce that whatever any program asks. ETHPS's own rules are stricter than the permission, and they only ever turn automation off by themselves. The honest limits: code running in the open page could use the session key, bounded by that permission. And the intent layer's judge model can be fooled ([failure_analysis.md](../../../failure_analysis.md), section 1); for an automatic payment no card stops it then, only the 10-second **Don't send** window and the permission's limits.

Back to [automations](../README.md).
