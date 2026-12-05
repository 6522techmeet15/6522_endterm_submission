# Inspecting what it does

[docs](../../README.md) > [user-control](../README.md) > inspecting

You should not have to trust ETHPS. You can read every line of it, and with debug mode on you can watch every step of every chat turn.

## Debug mode

Turn it on with `app.debug = true` in `ethps.local.toml` (or `ETHPS_DEBUG=1`) and restart. It is for testing: it shows more than a normal user needs.

| Where | What it shows |
|---|---|
| **Agent communication** tab | Each chat turn as a graph, one column per step. Click a box to see the message as typed, the exact request and response of every model call (the redacted prompt when the model is hosted), every tool call and result, the intent judge's question and answer and what code decided from it, and every check that changed or stopped the turn ([debug-log.tsx](../../../source/apps/web/src/features/chat/components/debug-log.tsx), [turn_log.py](../../../source/packages/agent/turn_log.py)) |
| Outgoing requests, in the same tab | Every HTTP request the chat server and the document reader sent: URL, the IP address it connected to (the proxy's if it used one), route, status, headers and bodies. Keys, cookies and key-like URL parameters are removed. Kept in memory only ([net_log.py](../../../source/packages/agent/agent_core/net_log.py)) |
| **Network** tab | Whether the light client runs and which block it verified, and every two-node check of a payment read: which second node answered, the block, and whether a Merkle proof or matching answers settled it ([chain-checks.ts](../../../source/apps/web/src/lib/chain-checks.ts)) |
| Guardrail reasons | Why a message or reply was stopped, next to the chat |

So for any task you can see what the model proposed, what you approved, what the wallet signed, and what went to an outside service. That is the four things the problem statement asks to be shown.

## Logs on disk

| File | Written | Holds |
|---|---|---|
| `.ethps-local/ethps.log` | always | start and stop events only: time, event, service, port, PID, exit code. Built from a fixed list of fields, so no chat text can get in ([run-state.mjs](../../../source/scripts/ethps/run-state.mjs)) |
| `.ethps-local/chat-server.log` | debug mode only | the chat server's own log lines. No user text, values, keys or answers |
| `.ethps-local/tor/<server>.log` | debug mode only | a Tor check at start, then whether each outgoing request went through the proxy or directly |
| `.ethps-local/turns/<chat id>.jsonl` | debug mode only | the turn records for the Agent communication tab |

The services' own terminal output is never written to a file. More in [local data](../../privacy/local-data/README.md).

## The page's activity list

Settings shows every transfer, swap and approval the assistant proposed and what became of it: blocked by checks, approved, sent, confirmed, failed, cancelled ([activity_db.py](../../../source/packages/agent/activity_db.py)). It is a record for you. It is never sent to the model and nothing reads it back into a decision.

Back to [user-control](../README.md).
