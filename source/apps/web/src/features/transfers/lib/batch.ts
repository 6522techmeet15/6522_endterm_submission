import type { IntentField } from "#packages/core/intent/index.js";
import type { BatchReview, BatchState, TransferReview } from "#packages/core/controller/index.js";
import { checkFeasibility, feasibilityInput, MAX_REQUEST_PAYMENTS, type Feasibility, type RowStatus } from "#packages/core/batch/index.js";
import { formatUnits } from "ethers";
import { shortAddress } from "../../../lib/format.js";
import type { Tone } from "../../../lib/utils.js";
import { allConfirmed, amountPhrase, isWaiting, reviewSummary } from "./transfer-review.js";

/** Payment groups (one MetaMask confirmation, all or nothing). Nothing here decides what may be sent. */

/** At most this many payments go in one request; more than MAX_BATCH_CALLS are shown and sent page by page (#410). */
export const GROUP_LIMIT = MAX_REQUEST_PAYMENTS;

export const STATE_TEXT: Readonly<Record<BatchState, [string, Tone]>> = {
  awaiting_user_approval: ["Waiting for your approval", "caution"],
  approved: ["Approved", "accent"],
  wallet_requested: ["With your wallet", "accent"],
  submitted: ["Sent", "accent"],
  confirmed: ["Confirmed", "positive"],
  reverted: ["Failed on chain", "negative"],
  rejected_by_user: ["Rejected in your wallet", "negative"],
  failed: ["Not sent", "negative"],
  dissolved: ["Ended", "neutral"],
};

export const ORIGIN_TEXT: Readonly<Record<BatchReview["createdBy"], string>> = {
  user: "You made this group.",
  assistant: "The assistant suggested this group. Check every payment below; it only arranges payments already waiting for you.",
  app: "The app put this swap together with the approval it needs, so Uniswap never gets permission without the swap.",
  turn: "The app grouped the payments from your last message. Check each one; to send them one at a time instead, cancel the group.",
};

/** One line per payment: a transfer names its amount and recipient; a swap or approval says what it does. */
export function memberText(m: TransferReview, nameOf: (address: string) => string | undefined): string {
  if (m.swap || m.approval) return reviewSummary(m).replace(/^a /, "").replace(/^./, (ch) => ch.toUpperCase());
  // A payment proposed by address still shows the saved contact's name, so the list is easy to check.
  const name = m.recipientName ?? nameOf(m.recipient);
  return `${amountPhrase(m)} to ${name ?? shortAddress(m.recipient)}`;
}

/** One turn's waiting transfers (at least two), even ones not approvable yet; the controller checks everything. */
export function turnGroup(reviews: readonly TransferReview[], turnIds: readonly string[]): string[] {
  const ids = reviews
    .filter((r) => turnIds.includes(r.proposalId) && isWaiting(r) && (r.kind === "native_transfer" || r.kind === "erc20_transfer") && !r.onlyInGroup)
    .filter((r) => !r.checks.some((c) => c.status === "fail"))
    .map((r) => r.proposalId);
  return ids.length >= 2 ? ids.slice(0, GROUP_LIMIT) : [];
}

/** Payments on the page that could go into one group: transfers waiting for approval. */
export function groupable(reviews: readonly TransferReview[]): TransferReview[] {
  return reviews.filter((r) => isWaiting(r) && (r.kind === "native_transfer" || r.kind === "erc20_transfer") && r.canProceed).slice(0, GROUP_LIMIT);
}

/** Every payment needs document ticks, so the card offers one confirmation for the whole list. */
export function documentGroup(batch: BatchReview): boolean {
  return batch.members.length > 0 && batch.members.every((m) => m.requiredConfirmations.length > 0);
}

/**
 * The values a group card asks the user to tick, once for the whole group: each field some payment asks for
 * (usually the recipients and the amounts), recipients first. One group tick confirms that field on every
 * payment that asks for it, so a group of ten payments needs two ticks, not twenty.
 */
export function groupTickFields(batch: BatchReview): IntentField[] {
  const fields = new Set(batch.members.flatMap((m) => m.requiredConfirmations.map((c) => c.field)));
  const order: IntentField[] = ["recipient", "amount"];
  return [...order.filter((f) => fields.has(f)), ...[...fields].filter((f) => !order.includes(f))];
}

/** The payments of a group that ask for `field`. */
export function membersAsking(batch: BatchReview, field: IntentField): string[] {
  return batch.members.filter((m) => m.requiredConfirmations.some((c) => c.field === field)).map((m) => m.proposalId);
}

/**
 * Whether Send may be pressed for the ticked payments. With every payment ticked: the controller's yes.
 * With some left out: the shared feasibility rules on the ticked ones (the controller checks the rest of
 * the group's rules again when it approves). Either way each ticked payment needs its own ticks.
 */
export function groupReady(batch: BatchReview, ticks: (proposalId: string) => ReadonlySet<IntentField>, leftOut: ReadonlySet<string> = new Set()): boolean {
  const picked = batch.members.filter((m) => !leftOut.has(m.proposalId));
  if (picked.length === 0 || !picked.every((m) => allConfirmed(m, ticks(m.proposalId)))) return false;
  if (picked.length === batch.members.length) return batch.canProceed;
  return (
    batch.state === "awaiting_user_approval" &&
    picked.every((m) => m.state === "awaiting_user_approval" && m.canProceed) &&
    groupFeasibility(batch, leftOut)?.canSend === true
  );
}

/** The card's live check of the ticked payments, with the controller's numbers; null for an older review without them. */
export function groupFeasibility(batch: BatchReview, leftOut: ReadonlySet<string>): Feasibility | null {
  if (!batch.feasibility) return null;
  return checkFeasibility(feasibilityInput(batch.feasibility), new Set(batch.memberIds.filter((id) => !leftOut.has(id))));
}

/** One row's note on the card: why it cannot be paid as things stand. */
export function rowNote(batch: BatchReview, f: Feasibility | null, status: RowStatus | undefined, asset: string | undefined): string | null {
  if (status === "blocked" && f && !f.feeCovered) return "The network fee cannot be paid from your ETH balance (or it could not be read).";
  if (status === "short") return `Not enough ${batch.feasibility?.assets[asset ?? ""]?.label ?? asset} left for this one. Untick it, or an earlier one.`;
  if (status === "blocked") return "Waits on a payment above that cannot be paid.";
  return null;
}

/** What is left per asset after the ticked payments and the fee ("0.02 ETH, 40 TUSD"); null while something cannot be paid. */
export function leftAfter(batch: BatchReview, f: Feasibility | null): string | null {
  if (!f?.canSend || !batch.feasibility) return null;
  const parts = Object.entries(f.remaining).flatMap(([asset, left]) => {
    const a = batch.feasibility!.assets[asset];
    return a && left !== null ? [`${formatUnits(left, a.decimals)} ${a.label}`] : [];
  });
  return parts.length ? parts.join(", ") : null;
}

/** The ticked payments' total per asset ("0.03 ETH + 40 TUSD"); null for an older review without the numbers. */
export function tickedTotal(batch: BatchReview, leftOut: ReadonlySet<string>): string | null {
  const view = batch.feasibility;
  if (!view) return null;
  const sums = new Map<string, bigint>();
  for (const row of view.rows) if (!leftOut.has(row.id)) for (const x of row.spends) sums.set(x.asset, (sums.get(x.asset) ?? 0n) + BigInt(x.amount));
  const parts = [...sums].flatMap(([asset, sum]) => (view.assets[asset] ? [`${formatUnits(sum, view.assets[asset].decimals)} ${view.assets[asset].label}`] : []));
  return parts.length ? parts.join(" + ") : null;
}

/** Payments of open requests waiting for a later page: they have no card of their own meanwhile. */
export function queuedIds(batches: readonly BatchReview[]): string[] {
  return batches.flatMap((b) => (b.request?.state === "open" ? b.request.queuedIds : []));
}

/** Automatic payments held after they could not be paid together, waiting for the user's answer. */
export function heldForUser(reviews: readonly TransferReview[]): TransferReview[] {
  return reviews.filter((r) => r.state === "auto_authorised" && r.execution?.heldForUser !== undefined);
}
