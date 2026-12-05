import type { TransferIntent } from "../intent/transfer.js";
import type { PolicyDecision, SpendingPolicy } from "../permissions/policy.js";
import { runPolicyChecks } from "./checks.js";

/** Policy-only decision (kept for existing callers). The controller uses the structured checks directly. */
export function validateTransfer(intent: TransferIntent, policy: SpendingPolicy): PolicyDecision {
  const failures = runPolicyChecks(intent, policy).filter((x) => x.status === "fail");
  if (failures.length) return { status: "denied", reasons: failures.map((x) => x.message) };
  return {
    status: "allowed",
    reasons: ["Policy checks passed; explicit user confirmation is still required."],
  };
}
