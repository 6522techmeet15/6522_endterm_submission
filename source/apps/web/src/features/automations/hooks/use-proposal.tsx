import { useState } from "react";
import type { AutomationProposeOutcome } from "#packages/core/automations/index.js";
import { toErrorInfo } from "#packages/shared/errors/errors.js";
import { Callout } from "@/components/ui/callout";
import { WalletRequestCard } from "@/features/automations/components/wallet-request-card";

/** Asks the service with the user's own values; the card (or the reason nothing was made) shows as `result`. */
export function useProposal() {
  const [outcome, setOutcome] = useState<{ requestId?: string; message?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (ask: () => Promise<AutomationProposeOutcome>) => {
    setBusy(true);
    try {
      const o = await ask();
      setOutcome(
        o.status === "awaiting_user_in_wallet"
          ? { requestId: o.requestId }
          : { message: o.status === "invalid" ? o.error.message : o.status === "needs_clarification" ? o.questions.join(" ") : o.message },
      );
    } catch (error) {
      setOutcome({ message: toErrorInfo(error).message });
    } finally {
      setBusy(false);
    }
  };
  const result = outcome && (outcome.requestId ? <WalletRequestCard requestId={outcome.requestId} /> : <Callout tone="caution" title={outcome.message ?? ""} alert />);
  return { busy, run, result, requestId: outcome?.requestId ?? null, reset: () => setOutcome(null) };
}
