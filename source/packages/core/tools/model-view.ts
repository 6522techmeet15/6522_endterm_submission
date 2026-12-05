import type { ToolResult } from "./registry.js";

/**
 * A tool result as the model reads it (#317): the page keeps the whole result for its cards and the intent layer, the
 * model gets what it answers with. Only fields are left out, by name, so every key the model still gets keeps its name:
 * the chat server hides amounts and addresses in tool results by key (packages/agent/span_reader/redaction.py), and
 * the reply check accepts an address or hash only when a tool result holds it (llm_guardrails/reply_checks.py), so
 * addresses and hashes always stay. Errors, and the documents read_document returns, are passed on whole.
 */
export function modelView(name: string, result: ToolResult): ToolResult {
  if (!result.ok || name === "read_document") return result;
  return { ...result, result: shorten(result.result, 0) };
}

/**
 * A transfer review's own records (controller/review.ts): the card shows them, the model never uses them. "asked" quotes
 * the user's message and "requiredConfirmations" are the card's own ticks, which the review's message already mentions.
 */
const REVIEW_LEFT_OUT = new Set(["provenance", "history", "digest", "intentLayerVersion", "createdAt", "sender", "recipientSource", "chainId", "gasLimit", "asked", "requiredConfirmations"]);
/** A transaction preview's call data (hundreds of hex digits) and gas details: what it does is in the result's own fields. */
const PREVIEW_LEFT_OUT = new Set(["data", "from", "gasLimit", "chainId"]);
/** Flags only worth saying when they are not their usual value. */
const USUAL: Record<string, unknown> = { needsTokenAcknowledgement: false, onlyInGroup: false, firstTimeRecipient: false, canProceed: true };

function shorten(value: unknown, depth: number, parent?: string): unknown {
  if (value === null || typeof value !== "object" || depth > 32) return value;
  if (Array.isArray(value)) return value.map((v) => shorten(v, depth + 1, parent));
  const object = value as Record<string, unknown>;
  const review = "proposalId" in object && "digest" in object;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(object)) {
    if (review && REVIEW_LEFT_OUT.has(key)) continue;
    if (parent === "preview" && PREVIEW_LEFT_OUT.has(key)) continue;
    if (key in USUAL && v === USUAL[key]) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    // The same amount in wei or raw units next to its decimal form ("balanceWei" by "balance", "amountInRaw" by "amountIn").
    if (/(Wei|Raw)$/.test(key) && (key.slice(0, -3) in object || `${key.slice(0, -3)}Eth` in object)) continue;
    if (key === "checks" && isCheckList(v)) {
      // A warning the review's "warnings" list already says is said once.
      const said = new Set(Array.isArray(object.warnings) ? object.warnings : []);
      const shown = v.filter((c) => (c.status === "fail" || c.status === "warn") && !said.has(c.message));
      if (shown.length) out.checks = shown;
      out.passedChecks = v.filter((c) => c.status === "pass").length;
      continue;
    }
    out[key] = shorten(v, depth + 1, key);
  }
  return out;
}

function isCheckList(value: unknown): value is { id: string; status: string; message: string }[] {
  return Array.isArray(value) && value.every((c) => typeof c === "object" && c !== null && "id" in c && "status" in c && "message" in c);
}
