import type { AutomationGuard, GuardedPayment, PaymentArgs, PaymentCheckOptions } from "../automations/types.js";
import { hasFailure, type CheckResult } from "../validation/checks.js";
import type { FieldConfirmation, FieldProvenance } from "../intent/layer.js";
import type { Address } from "../wallet/types.js";
import type { RejectionPause } from "./pause.js";
import type { TransferChecks } from "./proposal-checks/transfer-checks.js";
import type { ProposalRules } from "./rules.js";
import type { AccessControllerOptions } from "./types.js";

export interface AutomationGuardDeps {
  readonly transferChecks: TransferChecks;
  readonly pause: RejectionPause;
  readonly rules: ProposalRules;
  readonly automation: AccessControllerOptions["automation"];
  readonly now: () => number;
}

/** A payment made later under a permission: what the account holds today does not decide it. */
const NOT_FOR_LATER = new Set<string>(["sufficient_balance", "token_balance", "gas_estimate"]);

/**
 * A worked-out amount ("10% of my ETH every month") is computed once, now: a permission holds a fixed amount per
 * period (ERC-7715), so it is not worked out again from the balance on each payment date (#473). Its tick says so.
 */
const FIXED_AMOUNT: Record<"later" | "repeat", string> = {
  repeat: "It is a fixed amount, the same each time: it is not worked out again from my balance later.",
  later: "It is worked out now: it is not worked out again from my balance on the payment date.",
};
function withFixedAmount(confirmations: readonly FieldConfirmation[], provenance: readonly FieldProvenance[], timing?: "later" | "repeat"): FieldConfirmation[] {
  const computed = provenance.some((f) => f.field === "amount" && f.sources.some((x) => x.kind === "computed"));
  if (timing === undefined || !computed) return [...confirmations];
  return confirmations.map((c) => (c.field === "amount" ? { ...c, prompt: `${c.prompt} ${FIXED_AMOUNT[timing]}` } : c));
}

/**
 * Lends the automations the checks every transfer goes through. Each payment is evaluated exactly
 * like `propose_transfer` (or the Direct form for the user's own values); a failure counts towards
 * the rejection pause and the automatic-payments guard like a rejected proposal.
 */
export function createAutomationGuard(d: AutomationGuardDeps): AutomationGuard {
  return Object.freeze({
    paused: () => d.pause.paused,
    async checkPayment(p: PaymentArgs, o: PaymentCheckOptions): Promise<GuardedPayment> {
      const token = p.token?.trim() || "ETH";
      const native = token.toUpperCase() === "ETH";
      const form = { recipient: p.recipient, asset: token, amount: p.amount ?? "" };
      // A dollar amount is propose_transfer's amountUsd: converted at the app's own price and checked as dollars.
      const amount = p.amountUsd !== undefined ? { amountUsd: p.amountUsd } : native ? { amountEth: p.amount } : { amount: p.amount };
      const ev =
        o.from === "user"
          ? await d.transferChecks.evaluate(form, o.purpose, form)
          : await d.transferChecks.evaluate({ recipient: p.recipient, ...(native ? {} : { token }), ...amount }, o.purpose, undefined, o.when, o.timing);
      const counts = o.purpose === "propose";
      if (ev.kind === "clarification") {
        if (counts && o.from === "agent" && ev.reasons.some((r) => r.code === "NOT_CHOSEN_BY_USER" || r.code === "CONFLICTS_WITH_USER")) {
          d.automation?.guard.recordRefusal();
        }
        return { kind: "clarification", questions: ev.questions };
      }
      if (ev.kind === "invalid") return { kind: "refused", error: ev.error };
      const checks: CheckResult[] = o.later ? ev.checks.filter((x) => !NOT_FOR_LATER.has(x.id)) : [...ev.checks];
      if (hasFailure(checks)) {
        if (counts) {
          if (o.from === "agent") d.automation?.guard.recordRefusal();
          d.pause.countRejection(null, d.now());
        }
        const failed = checks.filter((x) => x.status === "fail").map((x) => x.message);
        return { kind: "refused", error: { code: "CHECKS_FAILED", message: `This payment failed the app's checks, so nothing was prepared: ${failed[0]}`, details: failed } };
      }
      const intent = ev.intent;
      if (intent.kind !== "native_transfer" && intent.kind !== "erc20_transfer") {
        return { kind: "refused", error: { code: "INTERNAL", message: "This payment could not be checked, so nothing was prepared. Ask again; if it keeps happening, the app needs fixing." } };
      }
      return {
        kind: "ok",
        recipient: intent.recipient as Address,
        amount: BigInt(intent.kind === "native_transfer" ? intent.amountWei : intent.amountRaw),
        token: intent.kind === "erc20_transfer" ? (intent.token as Address) : null,
        checks,
        provenance: ev.provenance,
        confirmations: [
          ...withFixedAmount(ev.confirmations, ev.provenance, o.from === "user" ? undefined : o.timing),
          ...(ev.timingTick !== undefined ? [{ field: "timing" as const, prompt: ev.timingTick }] : []),
        ],
        ...(ev.claim !== undefined ? { claim: ev.claim } : {}),
        ...(ev.conversion ? { conversion: ev.conversion } : {}),
      };
    },
  });
}
