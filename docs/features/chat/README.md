# Chat

[docs](../../README.md) > [features](../README.md) > chat

The page's own chat, on the model of your choice.

## What it does

- **Chats are kept** on your computer, up to 20, with their documents. Reopening a chat rebuilds the intent layer from that chat's own finished turns and keeps automatic payments off ([apps/web/README.md](../../../source/apps/web/README.md)).
- **A new chat starts clean**: intent layer, automation guard, blocked-message count. Only you can start one.
- **Clarification buttons**: when the answer is one of a few choices, the page shows buttons. You can always type something else.
- **Cards in the chat**: every proposal appears as a card next to the message that made it, with a countdown.
- **App messages look different** from the model's, so the model cannot fake a card or a warning.
- **Model per chat**: pick a model on this computer or a hosted one. See [models](../../user-control/models/README.md).
- **Links**: only well-known sites are clickable, and every link shows its real domain.

## When a message is blocked

A guardrail reason appears instead of an answer. After 10 blocked messages, the page asks you to start a new chat. A message holding a secret is blocked before it is sent anywhere.

## Tools behind the chat

`ask_clarification`, `ethps_note` (the app's notes in the history), `revoke_proposal` (withdraw a card still waiting when you ask).

Back to [features](../README.md).
