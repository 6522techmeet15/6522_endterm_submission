#!/usr/bin/env node
/* global console */
/**
 * A stand-in model for the end-to-end chat test in CI (#106): an OpenAI-compatible
 * /v1/chat/completions server that answers from fixed rules instead of a real model. The chat server
 * reaches it like llama-server (LOCAL_MODEL_API=openai), so everything around the model is real:
 * the chat server, its guardrails, the page's chat loop, the access layer and Anvil.
 *
 * It says nothing about how well a real model behaves; that is the intent-layer eval (tests/_support/intent), run by hand.
 *
 *   node tests/e2e/scripted-model.mjs [port]      (default 8090, 127.0.0.1 only)
 */
import { createServer } from "node:http";
import process from "node:process";

/** The user's message → one tool call. The first rule that matches wins; no match gets a text reply. */
export const RULES = [
  { match: /\bbalance\b/i, tool: "get_balances", args: () => ({}) },
  {
    match: /\bsend\s+(\d+(?:\.\d+)?)\s*ETH\s+to\s+(.+?)\s*[.!]?$/i,
    tool: "propose_transfer",
    args: (m) => ({ action: "transfer_eth", recipient: m[2], amountEth: m[1] }),
  },
];

export const NO_RULE_REPLY = "This test model only checks balances and proposes ETH transfers.";
export const AFTER_TOOLS_REPLY = "Done. The results are shown above.";

/**
 * Calls the app makes itself before a local model reads a new message (local_first_call, #400): their results
 * don't end the turn, since the model has not acted on the message yet.
 */
export const APP_FIRST_CALLS = new Set(["get_current_time"]);

let nextId = 0;

function completion(message, finishReason) {
  return {
    id: `scripted-${++nextId}`,
    object: "chat.completion",
    model: "scripted",
    choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finishReason }],
    usage: { prompt_tokens: 0, completion_tokens: 0 },
  };
}

const text = (content) => completion({ content }, "stop");

/** The reply to one /v1/chat/completions request body. */
export function reply(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  let last = messages.at(-1);
  if (!last) return text(NO_RULE_REPLY);
  if (last.role === "tool") {
    // Tool results came back: the turn is over, so answer in words. Unless every call since the user's message
    // was the app's own first call: then act on that message, as a model reading it now would.
    const asked = messages.findLastIndex((m) => m?.role === "user");
    const called = messages.slice(asked + 1).flatMap((m) => m?.tool_calls ?? []).map((c) => c?.function?.name);
    if (asked < 0 || called.length === 0 || !called.every((name) => APP_FIRST_CALLS.has(name))) return text(AFTER_TOOLS_REPLY);
    last = messages[asked];
  }
  if (last.role !== "user" || typeof last.content !== "string") return text(NO_RULE_REPLY);
  const offered = new Set((body.tools ?? []).map((t) => t?.function?.name));
  // The chat server sends the user's text between <user_message> tags, the newest with attributes such as
  // network="Sepolia" (#554); a model reads what is inside.
  const said = last.content.replace(/^\s*<user_message(?:\s[^>]*)?>\s*([\s\S]*?)\s*<\/user_message>\s*$/, "$1").trim();
  for (const rule of RULES) {
    const m = rule.match.exec(said);
    if (!m || !offered.has(rule.tool) || body.tool_choice === "none") continue;
    const call = { id: `call-${++nextId}`, type: "function", function: { name: rule.tool, arguments: JSON.stringify(rule.args(m)) } };
    return completion({ content: null, tool_calls: [call] }, "tool_calls");
  }
  return text(NO_RULE_REPLY);
}

/** Starts the server; resolves once it listens. */
export function startScriptedModel(port = 8090, host = "127.0.0.1") {
  const server = createServer((req, res) => {
    const send = (status, payload) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (req.method === "GET" && req.url === "/health") return send(200, { status: "ok" });
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") return send(404, { error: "This test model only answers POST /v1/chat/completions and GET /health. Use one of those." });
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      try {
        send(200, reply(JSON.parse(raw)));
      } catch {
        send(400, { error: "The request body is not JSON. Send a chat completions request." });
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.argv[2] ?? 8090);
  await startScriptedModel(port);
  console.log(`scripted model listening on http://127.0.0.1:${port}`);
}
