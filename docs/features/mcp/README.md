# Claude Code, Codex and Claude Desktop

[docs](../../README.md) > [features](../README.md) > mcp

ETHPS can be used from an AI assistant you already have, through MCP. Setup registers the installed copy with Claude Code, Codex and Claude Desktop.

## How it works

```
Claude Code ──MCP (stdin/stdout)──▶ MCP server (apps/mcp) ──long polling──▶ wallet page in your browser ──▶ MetaMask
```

The MCP server has **no wallet logic and holds no wallet data** ([server.ts](../../../source/apps/mcp/server.ts)). It serves the wallet page on its own local port (5180), opens it in your browser when a tool is first needed, and passes each tool call to that page, which runs it with its own registry ([mcp-bridge.ts](../../../source/apps/web/src/features/mcp-bridge/lib/mcp-bridge.ts)). Checks, cards, approval and MetaMask all stay in the page. No tool can approve, sign or send. `wait_for_result` waits for a card's outcome, and takes limit-order ids too.

Off a local Anvil chain the wallet page reads the chain through the chat server's relay, so the MCP server starts the chat server on the first wallet call, as it starts Anvil, and stops it when it stops. One already running with this setup's token is used instead.

The page and the server share a token made fresh at each server start; the page keeps it in that tab's session storage, out of the address bar. The bridge runs the same Host, Origin and token checks as the other local servers.

## What changes in this mode

The page never sees your conversation with the outside assistant, so it cannot check that a value came from your words, and it does not pretend to. Every value counts as the assistant's ([mcp.ts](../../../source/packages/core/intent/mcp.ts)):

- a recipient from your contacts is fine as it is, and the card names the contact;
- any other address needs your tick on the card;
- an ENS name is looked up by code, then treated like any other address;
- dollar amounts are converted to ETH at the app's own price, and the card shows the conversion;
- "all of my ETH" (`wholeBalance`) is not offered: only your own typed words may ask for a whole balance, and the page never sees them;
- amounts are limited by your spending limit, and every usual check runs.

Privacy also differs: the outside assistant's company sees your conversation as you typed it. ETHPS's hidden values apply only to its own chat.

## The installed copy

The MCP server runs from the read-only installed copy. If a file there was changed (an assistant "fixing" a check), it starts nothing and every tool answers with the names of the changed files and how to restore them. See [install and updates](../../user-control/install-and-updates/README.md).

Back to [features](../README.md).
