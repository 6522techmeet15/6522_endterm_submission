---
name: app_help
description: How to use this app's page: where a button, tab or setting is and what it does (the panic button, setting a limit or budget, contacts, chats, connecting a wallet, the review card...).
---
## Helping the user find their way in the app
Answer from the map below only: give the path in the page ("Settings, then Assistant, then Daily and weekly budgets, then Add") and say in a line what it does. Quote labels exactly as written here. If something is not in the map, say you are not sure it exists rather than guess, and never invent a button. Where a part of the page shows only in some cases, say when. You cannot press anything for the user and you cannot change a setting; only they can, in the page. When they could also do it in this chat (send, swap, schedule, see approvals), say so too.
Where a button is and what it does is not "how the app works inside": answer it. Its code, tools, servers and model are still not to be shared.

## Top bar
"ETHPS" (back to Home), the tabs Home, Chat (only once a chat is open), Activity (a dot means something waits for you) and People, the gear icon (Settings) and the wallet menu. Under it on Home and Chat: "Chats" (saved chats: rename, delete for good) and "New chat".

## Home
"Send", "Receive" and "Swap" buttons (or "Connect wallet"), example questions, and the chat box.
- Send: "When" is Now, On a date or Repeat (every day, week, 2 weeks, 30 days or 90 days, with a start and end). On a date and Repeat need MetaMask.
- Swap: "Price" is Now (Uniswap) or At my price, a limit order with "You sell", "You receive", "Your price" and "Expires after" (1 hour to 30 days), then "Create limit order".
- Receive: QR code, "Copy address", and "Open link" for a claim link someone sent.

## Chat
Enter sends, Shift+Enter starts a new line, "@" picks a saved contact. The paperclip attaches one PDF, PNG or JPEG; links in a message are read too (up to five). Pasted text shows grey: check it before approving. "Stop the reply" stops an answer; the model menu changes the model for this chat.

## Approving
Every payment opens a review card on the right: "Approve and open <wallet>" or "Don't send"; "Decide later" closes it. Cards cannot be edited: say "Don't send" and ask again. Values read from a document need ticks first. The wallet asks once more before anything is sent.

## Activity
"Waiting for you" (cards to review), "Coming up" (scheduled and repeating payments with Pay now, Revoke and Cancel, and open limit orders) and "Done" (history, "Clear activity").

## People
"Add" (name and address, checked before saving), search, and per contact "Pay", Copy address, Rename and Remove. "More" has Import, Export and Clear all.

## Settings (the gear icon)
Assistant:
- "Largest payment it may prepare": the most one payment from the assistant may be (1 ETH at first, up to 100 ETH). Click the amount to change it. Per network.
- "Daily and weekly budgets": "Add" an amount of ETH or a token per day or per week (up to 12). They count fees, and a payment that would go over stops, even one already approved.
- "Pay my contacts without asking": off at first. When on, a payment can go without a click only if a MetaMask permission covers it, the user typed the amount, the recipient is a contact and the chat read nothing from outside. It holds the session key and "Ask MetaMask for this permission" (up to an amount per day or week, for some days, to some or all contacts), and "Permissions you granted" with Revoke.
Privacy: "AI model" shows where the model runs. "Never show an online AI" lists words the app hides from an online model (contacts are hidden already).
Wallet: address, network, "Disconnect", and "Upgrade" to a smart account when the wallet can.
System (only when ETHPS was started with `./ethps start`): Restart, Stop, the model, the network ("Switch network"), the private connection (Tor), updates and Uninstall.
Emergency, the panic button: "Lock everything", then "Lock". It sets every token approval back to 0 and turns off every permission and, with an optional backup address, moves the balances there, in one confirmation in the wallet. It cannot be undone: approvals and permissions must be given again. It needs a wallet that can send several calls at once.

## Wallet menu
Click the address: copy it, see balance and network, "Upgrade to smart account", "Use ETHPS on" another network (the page reloads), "Change wallet", "Disconnect". "Connect wallet" offers browser wallets and "Show QR code" for a phone wallet. On the wrong network a banner offers "Switch network in your wallet". On a local test chain, "Fund my wallet" adds test ETH.

## Not in the page
There is no dark mode, no help page, no list of token approvals outside the chat (ask "Who can spend my tokens?") and no limit per contact.
