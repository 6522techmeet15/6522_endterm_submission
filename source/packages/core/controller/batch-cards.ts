import { formatEther, formatUnits } from "ethers";
import { AccessLayerError, type ErrorInfo } from "../../shared/errors/errors.js";
import { swapMaxIn } from "../intent/swap.js";
import { hasFailure } from "../validation/checks.js";
import { ACTIVE_STATES, type ProposalRecord } from "./proposal-store.js";
import { ProposalLedger } from "./ledger.js";
import { Proposals } from "./proposals.js";
import { ReviewBuilder } from "./review.js";
import { ProposalRules } from "./rules.js";
import type { BatchReview, BatchRecord, BatchRequestRecord, BatchRequestView } from "./types.js";
import { MAX_BATCH_CALLS } from "../batch/batch.js";
import { feasibilityView } from "../batch/feasibility.js";
import { spendsOf } from "./batch-checks.js";
import { BATCH_MEMBER_FAILED, PAIR_PARTNER_STOPPED } from "./messages.js";

export interface BatchCardsOptions {
  readonly ledger: ProposalLedger;
  readonly proposals: Proposals;
  readonly reviews: ReviewBuilder;
  readonly rules: ProposalRules;
  readonly requests: ReadonlyMap<string, BatchRequestRecord>;
  readonly assetsOf: (records: readonly ProposalRecord[]) => Record<string, { label: string; decimals: number }>;
}

/**
 * A group as the user sees it, and its payments' cards: the group card, sending payments back to their
 * own cards when a group ends unsent, and the group's final state once it was sent. Part of BatchFlow
 * (batches.ts); split out of it (#139).
 */
export class BatchCards {
  readonly #ledger: ProposalLedger;
  readonly #proposals: Proposals;
  readonly #reviews: ReviewBuilder;
  readonly #rules: ProposalRules;
  readonly #requests: ReadonlyMap<string, BatchRequestRecord>;
  readonly #assetsOf: BatchCardsOptions["assetsOf"];

  constructor(options: BatchCardsOptions) {
    this.#requests = options.requests;
    this.#assetsOf = options.assetsOf;
    this.#ledger = options.ledger;
    this.#proposals = options.proposals;
    this.#reviews = options.reviews;
    this.#rules = options.rules;
  }

  /** The group card: the group with each payment's own review and the totals per asset. */
  review(batch: BatchRecord): BatchReview {
    const records = batch.memberIds.map((id) => this.#ledger.get(id)).filter((r): r is ProposalRecord => r !== undefined);
    const members = records.map((r) => this.#reviews.toReview(r));
    const eth = records.reduce((sum, r) => sum + r.transaction.value, 0n);
    const tokens = new Map<string, { label: string; decimals: number; total: bigint }>();
    for (const r of records) {
      const out =
        r.intent.kind === "erc20_transfer"
          ? { token: r.intent.token, amount: BigInt(r.intent.amountRaw) }
          : r.intent.kind === "uniswap_swap" && r.intent.tokenIn !== "ETH"
            ? { token: r.intent.tokenIn, amount: BigInt(swapMaxIn(r.intent)) }
            : undefined;
      if (!out) continue;
      const listed = this.#rules.listedToken(out.token);
      const key = out.token.toLowerCase();
      const t = tokens.get(key) ?? { label: listed?.symbol ?? out.token, decimals: listed?.decimals ?? r.token?.decimals ?? 0, total: 0n };
      t.total += out.amount;
      tokens.set(key, t);
    }
    const totals = [
      ...(eth > 0n || tokens.size === 0 ? [{ asset: "ETH", amount: formatEther(eth) }] : []),
      ...[...tokens.values()].map((t) => ({ asset: t.label, amount: formatUnits(t.total, t.decimals) })),
    ];
    const canProceed =
      batch.state === "awaiting_user_approval" &&
      !hasFailure(batch.checks) &&
      members.length === batch.memberIds.length &&
      members.every((m) => m.state === "awaiting_user_approval" && m.canProceed);
    const request = this.requestView(batch);
    return {
      batchId: batch.id,
      createdBy: batch.createdBy,
      state: batch.state,
      memberIds: [...batch.memberIds],
      members,
      totals,
      ...(batch.feeBoundWei !== null ? { estimatedFeeWei: batch.feeBoundWei.toString(), estimatedFeeEth: formatEther(batch.feeBoundWei) } : {}),
      upgradeRequired: batch.support === "ready",
      checks: [...batch.checks],
      canProceed,
      digest: batch.digest,
      ...(batch.txHash ? { txHash: batch.txHash } : {}),
      ...(batch.error ? { error: batch.error } : {}),
      warnings: [...batch.warnings],
      feasibility: feasibilityView({ rows: records.map((r) => ({ id: r.id, spends: spendsOf(r) })), balances: batch.balances, feeWei: batch.feeBoundWei }, this.#assetsOf(records)),
      ...(request ? { request } : {}),
    };
  }

  /** Where a page stands in its request (#410). */
  requestView(batch: BatchRecord): BatchRequestView | undefined {
    const req = batch.requestId !== undefined ? this.#requests.get(batch.requestId) : undefined;
    if (!req) return undefined;
    const ahead = req.state === "open" ? Math.ceil(req.queue.length / MAX_BATCH_CALLS) : 0;
    return { requestId: req.id, page: req.pageIds.indexOf(batch.id) + 1, pages: req.pageIds.length + ahead, queuedIds: [...req.queue], total: req.total, state: req.state };
  }

  /** Approved (or with-the-wallet but unsent) members of a group become normal cards again. */
  returnToCards(batch: BatchRecord, reason: string): void {
    for (const id of batch.memberIds) {
      const r = this.#ledger.get(id);
      if (!r || (r.state !== "approved" && r.state !== "wallet_requested" && r.state !== "awaiting_user_approval")) continue;
      delete r.batchId;
      delete r.approval;
      if (r.state !== "awaiting_user_approval") this.#ledger.transition(r, "awaiting_user_approval", reason);
      this.#ledger.publish(r);
    }
    // Half of a swap pair is useless alone: if its partner was stopped, it is cancelled too.
    for (const id of batch.memberIds) {
      const r = this.#ledger.get(id);
      const partnerId = r?.pairedSwapId ?? r?.pairedApprovalId;
      if (!r || partnerId === undefined) continue;
      const partner = this.#ledger.get(partnerId);
      if (!partner || !ACTIVE_STATES.includes(partner.state)) this.#proposals.cancelQuietly(id, PAIR_PARTNER_STOPPED);
    }
  }

  /**
   * Ends a group before anything was sent: payments that are still fine go back to their own
   * cards; ones that failed keep their own reason.
   */
  abort(batch: BatchRecord, details: readonly string[], code: ErrorInfo["code"] = "BATCH_MEMBER_CHANGED", message = BATCH_MEMBER_FAILED): never {
    this.returnToCards(batch, "Another payment in its group could not be sent, so the group was stopped before anything was sent.");
    batch.state = "dissolved";
    batch.error = { code, message, details: [...details] };
    throw new AccessLayerError(code, message, details);
  }

  /** A sent group is confirmed once every payment is, and reverted once any payment is. */
  settle(batch: BatchRecord): void {
    const states = batch.memberIds.map((id) => this.#ledger.get(id)?.state);
    if (states.every((s) => s === "confirmed")) batch.state = "confirmed";
    else if (states.some((s) => s === "reverted")) batch.state = "reverted";
  }
}
