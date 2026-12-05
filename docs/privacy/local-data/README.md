# What is stored and logged

[docs](../../README.md) > [privacy](../README.md) > local-data

Everything ETHPS keeps is on your computer. Nothing is kept by our team, because there is no server of ours to keep it.

## Stored

| Where | What | Notes |
|---|---|---|
| `general.db` (SQLite, in your data folder) | contacts, chats, activity, the text of checked documents, private words, and the page's saved settings, proposals, permissions, budgets and limit orders | one file, readable only by your account (`0600`, set before SQLite opens it; Windows has no such mode bits) ([general_db.py](../../../source/packages/agent/general_db.py)). Only the page writes it, through the chat server's token- and origin-checked routes. No agent tool can reach contacts or private words |
| Chats in `general.db` | each chat's entries | a user entry is kept in its redacted form, never as the raw prompt. Any entry holding a key or seed phrase is refused. At most 20 chats; the oldest is deleted first, with its documents ([chats_db.py](../../../source/packages/agent/chats_db.py)) |
| Documents in `general.db` | the reader's verdict and the text a person can see | the file itself is never stored. Deleted with its chat ([documents_db.py](../../../source/packages/agent/documents_db.py)) |
| A file in your data folder | the session key for automatic payments, if you turned them on | held by the chat server, never in the browser: readable only by your account (`0600`), never returned, put in a response or logged. The page only learns its address ([session_keys.py](../../../source/packages/agent/session_keys.py)) |
| Browser storage (localStorage) | only which chat is open | everything else moved to `general.db` |
| `.env` | the local servers' tokens, and API keys you added | never committed, never shown to the page except the `VITE_` tokens it needs |
| `ethps.local.toml`, `.ethps-local/profile.json` | your settings and setup choices | no secrets: the loaders refuse anything that looks like a key |

The session key has two honest limits. It is not encrypted at rest, because automatic payments run unattended and nobody is there to type a password. And code running in the page with the chat token can ask the chat server to sign with it. What bounds the damage is the on-chain permission it spends under, which only you can grant ([ongoing permissions](../../intent-and-signing/ongoing-permissions/README.md), [security](../../attack-resistance/security/README.md#the-session-key-for-automatic-payments)).

These files trust programs running under your account: such a program could edit `general.db` or read `.env`. Websites and AI agents cannot ([security](../../attack-resistance/security/README.md#data-on-this-computer)).

## Logged

| Log | When | What it never holds |
|---|---|---|
| Chat server terminal output | always, not written to a file | user text, tool arguments, addresses, amounts, keys. One line per agent step and per request, with names and outcomes |
| `.ethps-local/ethps.log` | always | anything but start and stop events, built from a fixed list of fields |
| `.ethps-local/chat-server.log` | debug mode only | user text, values, keys or answers |
| `.ethps-local/tor/*.log` | debug mode only | prompts, replies, keys, links or values |
| `.ethps-local/turns/*.jsonl` | debug mode only | holds full turn records for the Agent communication tab. This one does hold chat text (the redacted prompt when the model is hosted), which is why it exists only in debug mode and is gitignored |
| Outgoing request log | debug mode only, in memory | keys, cookies, `Authorization` headers, key-like URL parameters |
| Audit events in the page | always | raw prompts, secrets or personal data ([events.ts](../../../source/packages/core/audit/events.ts)) |

Contacts, private words, activity rows, Etherscan lookups and relayed chain requests are logged by count or outcome only, never by content.

## Deleting

Deleting a chat in the page deletes its documents. Uninstalling, on the page or with `./ethps uninstall`, asks about each part separately and keeps anything you do not tick:

- **Your data:** settings and saved API keys, contacts, and chat history (with activity and checked documents). Ticking all three removes the data folder.
- **Local models:** each Ollama model on the computer, with its size. A model you had before ETHPS is removed only if you tick it.
- **Tools:** Ollama, Foundry and Node.js, shown only if ETHPS installed them.

In a terminal: `--remove-data=settings,contacts,chats`, `--remove-models=<name>,<name>` and `--remove-tools=ollama,foundry,node`. Debug-mode turn files stay until you delete them.

Back to [privacy](../README.md).
