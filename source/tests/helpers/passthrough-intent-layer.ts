import type { GroundContext, GroundOutcome, IntentLayer } from "../../packages/core/intent/layer.js";
import { normalizeTransferProposal } from "../../packages/core/intent/proposal.js";

/**
 * Test only: no intent checks. The shared normaliser's schema checks and exact address-book resolution,
 * and nothing else. It records nothing and never asks where a value came from, so tests of the
 * controller's own mechanics are not refused by the intent layer. Product code cannot import tests/
 * (eslint.config.js).
 */
export function createPassthroughIntentLayer(): IntentLayer {
  return {
    version: "test-passthrough",
    observeUserMessage: () => undefined,
    observeToolResult: () => undefined,
    forgetTurn: () => undefined,
    reset: () => undefined,
    groundSwap: () => ({ kind: "intent", provenance: [], confirmations: [] }),
    groundTransfer(args: unknown, ctx: GroundContext): GroundOutcome {
      const n = normalizeTransferProposal(args, ctx);
      if (n.kind === "invalid" || n.kind === "needs_token") return n;
      if (n.kind === "clarification") {
        return { kind: "clarification", missing: n.missing, questions: n.questions, reasons: n.missing.map((field) => ({ field, code: "MISSING_VALUE" })) };
      }
      return {
        kind: "intent",
        intent: n.intent,
        recipientSource: n.recipientSource,
        ...(n.recipientName !== undefined ? { recipientName: n.recipientName } : {}),
        provenance: [],
        confirmations: [],
      };
    },
  };
}
