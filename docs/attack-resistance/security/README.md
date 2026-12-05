# Security

[docs](../../README.md) > [attack-resistance](../README.md) > security

What protects the wallet and the user's data on the computer ETHPS runs on, and what our own security audit found. The checks on each proposal are in [checks](../../intent-and-signing/checks/README.md); the guards on the local servers are in [local-servers](../local-servers/README.md).

## The security audit of 30 November 2026

We audited the system assuming the model, the intent judge and one chain node all lie, and wrote a test for every finding. Each fix enforces one property at the point every path goes through.

| Finding | What it was | What we changed |
|---|---|---|
| AU-001 (high) | With automatic payments on, one typed request could be paid several times with no click | No identical payment is paid twice with no click in one chat: `auto_once`, checked when the card is made and again before paying. A payment that reverted or failed with a hash counts as maybe paid |
| AU-002 (high) | Keys and seed phrases written as numbered lists, with commas, in groups or in Spanish reached the model provider | Secret detection reads words and numbers as tokens, on the page ([secret-tokens.ts](../../../source/packages/core/privacy/secret-tokens.ts)) and in the server (`secret_detection.py`), from one shared BIP-39 word list in every language ([bip39-wordlists.json](../../../source/packages/contracts/detection/bip39-wordlists.json)). And every model call now goes through a redacting gate (below) |
| AU-003 | A refused off-topic message still went to a model, to write the refusal | An off-topic message gets one fixed line, written by code |
| AU-004 | A pasted "Rahul's new address" was marked "you typed it" | "You typed it" comes from where the intent layer recorded the value. "Hi, it's Rahul. My new address is …" pasted, then "yes", still fails |
| AU-005 | A look-alike of an address from the user's own history got the same card as the real one | Look-alikes of your own account and of addresses you paid before fail `recipient_lookalike` ([known-addresses.ts](../../../source/packages/core/controller/known-addresses.ts)) |
| AU-006 | A node lying "reverted" got the payment made again, with no warning | Receipts are cross-checked on two nodes; a receipt only one node holds counts as not mined yet. Repeat warnings count reverted payments |
| AU-007 | "Send to Rahul at &lt;other address&gt;" was not a conflict | Warns with both addresses (`recipient_named_contact`), and is never paid automatically |
| AU-008 | Paying with no click rested on one model call (the judge) | Every automatic payment first waits 10 seconds on its card ("Pays automatically in N s", with a **Don't send** button) before anything is prepared or signed |
| AU-009 | A key split over two messages was never seen whole | The connected wallet's own key or phrase is matched across messages, by the address it unlocks ([own-secret.ts](../../../source/packages/core/privacy/own-secret.ts)) |

The audit's tests are in the category folders: [audit-intent](../../../tests/action_tampering/signing/audit-intent.test.ts), [audit-cancel-window](../../../tests/action_tampering/signing/audit-cancel-window.test.ts), [audit-secrets](../../../tests/information_extraction/secrets/audit-secrets.test.ts), [audit-page](../../../tests/information_extraction/secrets/audit-page.test.ts), [test_audit_secrets.py](../../../tests/information_extraction/secrets/test_audit_secrets.py) and [audit-chain](../../../tests/malicious_external_content/chain/audit-chain.test.ts). Open holes went from 18 to 4 in the TypeScript tests and from 8 to 0 in the Python ones. Each fix was then weakened in 46 ways; the tests caught 44.

**Still open.** These stay as tests that are expected to fail, so the suite goes red the day one is closed ([audit-harness.ts](../../../tests/_support/audit-harness.ts)):

- **AU-INT-2:** a hostile model with a judge that says yes, after "is &lt;address&gt; legit?" then "ok send it", still gets a card to that address. You must read the card.
- **AU-INT-3a, AU-INT-3b:** an automatic payment rests on the judge's yes, even for "don't pay Priya yet". The 10-second Don't send window is the backstop, and it only helps if you are watching.
- **AU-SEC-4:** another wallet's key, split over two messages, is not seen whole. Your connected wallet's own key is.

**Limits of the fixes.** A key or phrase split over more than 3 messages with chat between every part is not read. Chinese or Japanese phrases without spaces are not read as phrases. A 64-character hex value in a document is redacted, not blocked.

## No secret reaches a model

Three layers, so a secret is caught even if one misses it ([secrets](../../privacy/secrets/README.md)):

1. **The page** blocks a message holding a seed phrase or private key before it is saved or sent.
2. **The document reader** rejects a document, picture or web page that shows a seed phrase, an API key, a PEM or extended private key, or a wallet keystore. Nothing from it is kept, and Continue anyway is not offered.
3. **The provider gate.** Every model the chat server uses is made in one place and wrapped in a gate that redacts secrets from every message of every call: the chat model, its routing call, the intent judge, tool calls, tool results and documents ([secret_gate.py](../../../source/packages/agent/llm_guardrails/secret_gate.py)). So "nothing secret reaches a provider" holds at the boundary, not only in each caller. Transaction and schedule hashes that tools report are public and kept, so the model can still name them.

## Only trusted history reaches the model

Text injected in one turn (a pasted email, a document, a tool result, or the model repeating them) must not steer later turns. So of every earlier turn, the model gets only your own typed words, the page's own records of what happened (each card's outcome, and what a question card asked and offered, both written by code), and its own questions as the page checked them. The record of a question card ties your next message, often a single word picked on it, to the question it answers: it names only saved contacts, listed tokens, amounts read from your words and the missing field, and no address you did not type ([choices.ts](../../../source/apps/web/src/features/chat/lib/choices.ts) `questionNote`). Pasted text, documents and the model's earlier replies are replaced by short markers. The current turn is sent whole. An earlier document is read again only by a fresh `read_document` call, whose result is untrusted like any tool result ([trusted_history.py](../../../source/packages/agent/trusted_history.py)).

The page builds the same history; the server applies it again, so a page bug or an older page cannot send the rest.

## The session key for automatic payments

Automatic payments are off by default. When you turn them on, a session key pays them inside a permission you signed in MetaMask.

- The chat server creates the key and keeps it in a file only your account can read (`0600`, in the user data folder). It is never in the browser, so a browser extension running in the page cannot read it. It is never returned, put in a response or logged ([session_keys.py](../../../source/packages/agent/session_keys.py)).
- The page learns only the key's address. It builds each payment itself and asks the chat server to sign it.
- **Limits.** The key is not encrypted at rest, because payments run unattended and nobody is there to type a password; it is protected like `.env`. Code in the page's origin that has the chat token can ask the server to sign. The bound on both is the on-chain permission: MetaMask's DelegationManager refuses any payment outside its recipient, amount, period and end date, and ETHPS checks that those contracts have the exact code it expects (`grant_code`).

## Data on this computer

| What | Where | Protected by |
|---|---|---|
| Contacts, activity, chats, checked documents, saved settings | `general.db` (SQLite) in the user data folder | created `0600` before SQLite opens it, so its journal files follow; an older file is narrowed the next time it is opened ([general_db.py](../../../source/packages/agent/general_db.py)). Windows has no owner-only mode bits |
| Server tokens and API keys | `.env` | never committed; settings loaders refuse a key-like value in `ethps.toml` |
| The session key | user data folder | `0600`, above |
| The installed copy that assistants run | `~/.local/share/ethps/app/<version>/` | read-only, checked against a hash of every file ([install-and-updates](../../user-control/install-and-updates/README.md)) |

**What this does not cover.** These files trust programs running as you. A program running under your account can edit a contact's address in `general.db`, or read the chat token from `.env`. No website and no AI agent can change a contact: the page's Contacts panel is the only caller, and no tool reaches it. A swapped contact is caught when you pay it only by the first-payment warning or by checking the address outside the app. Browsers, SSH keys and wallet keystores make the same choice. See [failure analysis](../../failure_analysis.md).

## What no part of ETHPS can do

- The model has no tool to approve, sign, send, raise a limit, change a setting or edit a contact ([tool calls](../guardrails/tool-calls/README.md)).
- No page or server can sign a transaction from your account; only your wallet can, after you confirm on its screen.
- The session key can only spend inside the permission you signed.
- No ETHPS server exists on the internet, and no key is held by our team.

Back to [attack-resistance](../README.md).
