import type { ProposalState, TransferReview } from "#packages/core/controller/index.js";
import type { WalletRequestView } from "#packages/core/automations/index.js";
import type { LimitRecord } from "#packages/core/limit/index.js";
import type { CardEntry, CardRecord } from "@/features/sessions/lib/entries";
import type { Services } from "@/providers/services";

/**
 * What a card in the chat says now. Read from its record (the controller, the limit orders or the
 * MetaMask requests) every time it is drawn, so the chat line, the approval window and Activity agree.
 */
export type CardStatus =
  /** Review opens it; `expiresAt` (Unix ms) is when it can no longer be approved. */
  | { readonly kind: "waiting"; readonly expiresAt: number | null }
  /** Inside the MetaMask permission: paid when the reply ends, unless the user cancels it. `payAt` (Unix ms) is set during the cancel window. */
  | { readonly kind: "automatic"; readonly payAt: number | null }
  | { readonly kind: "running"; readonly line: string }
  | { readonly kind: "final"; readonly line: string };

/** A card whose record is gone (kept records are capped, or the page reloaded): it cannot be approved. */
export const CARD_GONE = "Expired: it can no longer be approved.";

const withReason = (line: string, reason: string | undefined) => (reason ? `${line} ${reason}` : line);

function transferStatus(r: TransferReview): CardStatus {
  const final = (line: string): CardStatus => ({ kind: "final", line });
  const lines: Record<ProposalState, () => CardStatus> = {
    awaiting_user_approval: () => ({ kind: "waiting", expiresAt: Date.parse(r.expiresAt) }),
    auto_authorised: () => ({ kind: "automatic", payAt: r.execution?.payAt ?? null }),
    session_signing: () => ({ kind: "running", line: "Paying automatically under your MetaMask permission." }),
    approved: () => ({ kind: "running", line: "With your wallet: confirm it there." }),
    wallet_requested: () => ({ kind: "running", line: "With your wallet: confirm it there." }),
    submitted: () => ({ kind: "running", line: "Sent. Waiting for the network to confirm it." }),
    confirmed: () => final("Confirmed."),
    reverted: () => final("Sent but reverted on chain. Only the network fee was spent."),
    rejected_by_user: () => final("You rejected it in your wallet. Nothing was sent."),
    rejected_by_checks: () => final("Blocked by the checks."),
    cancelled: () => final(r.error?.code === "WITHDRAWN_AT_REQUEST" ? r.error.message : "Cancelled. Nothing was sent."),
    expired: () => final("Expired before it was approved. Nothing was sent."),
    failed: () => final(withReason("Failed. Nothing was sent.", r.error?.message)),
    invalidated: () => final(withReason("Stopped because something changed. Nothing was sent.", r.error?.message)),
  };
  return lines[r.state]();
}

function limitStatus(r: LimitRecord): CardStatus {
  switch (r.state) {
    case "awaiting_user_approval":
      return { kind: "waiting", expiresAt: r.expiresAt };
    case "running":
      return { kind: "running", line: "Its steps are running in your wallet." };
    case "done":
      return { kind: "final", line: r.kind === "limit_order" ? "Placed: CoW fills it when the price is reached." : "Done." };
    case "rejected_by_user":
    case "failed":
      return { kind: "final", line: r.error?.message ?? "It did not go through." };
    case "cancelled":
      return { kind: "final", line: "Dismissed. Nothing was done." };
    case "expired":
      return { kind: "final", line: "Expired before it was approved. Nothing was done." };
  }
}

function walletStatus(v: WalletRequestView): CardStatus {
  switch (v.state) {
    case "waiting_for_user":
      return { kind: "waiting", expiresAt: v.expiresAt ?? null };
    case "in_wallet":
      return { kind: "running", line: v.request.method === "app_key_ticket" ? "Signing inside your spend limit." : "With your wallet: confirm it there." };
    case "done":
      // A ticket never reaches the wallet: the app's key signed it inside the spend limit.
      return { kind: "final", line: v.request.method === "app_key_ticket" ? "Approved. MetaMask was not needed." : "Done in your wallet." };
    case "rejected":
      return { kind: "final", line: "You rejected it in your wallet. Nothing was done." };
    case "failed":
      return { kind: "final", line: withReason("It did not go through.", v.result?.error?.message) };
    case "dismissed":
      return { kind: "final", line: v.result?.error?.code === "PROPOSAL_EXPIRED" ? "Expired before it was opened. Nothing was sent to your wallet." : "Dismissed. Nothing was sent to your wallet." };
  }
}

/** The card's state now; null while the wallet core is still starting (nothing is known yet). */
export function cardStatus(entry: CardEntry, core: Pick<Services["core"], "controller" | "limits" | "automations">): CardStatus | null {
  if (!core.controller) return null;
  const gone: CardStatus = { kind: "final", line: entry.outcome ?? CARD_GONE };
  if (entry.card === "transfer") {
    try {
      return transferStatus(core.controller.getReview(entry.ref));
    } catch {
      return gone;
    }
  }
  if (entry.card === "limit") {
    const r = core.limits?.list().find((x) => x.id === entry.ref);
    return r ? limitStatus(r) : gone;
  }
  const v = core.automations?.requests().find((x) => x.requestId === entry.ref);
  return v ? walletStatus(v) : gone;
}

/** The line under the card's text, as the chat shows it (a waiting card's countdown is drawn next to it). */
export function statusLine(entry: CardEntry, status: CardStatus): string {
  if (status.kind === "waiting") return `Waiting for your approval${entry.note ? ` (not paid automatically: ${entry.note})` : ""}.`;
  if (status.kind === "automatic") return "Inside your MetaMask permission: it is paid automatically when this reply ends.";
  return status.line;
}

/** The card as one line: its text and its status line, what the chat shows without the countdown. The model gets this. */
export function cardLine(entry: CardEntry, status: CardStatus | null): string {
  return status ? `${entry.text} ${statusLine(entry, status)}` : entry.text;
}

/**
 * The card as later turns get it (#409): its line, its state alone and, for a transfer of ETH or a listed token,
 * what it moves. Written by code from the record, never from model text (entries.ts buildModelContext).
 */
export function cardRecord(entry: CardEntry, status: CardStatus | null, review?: TransferReview | null): CardRecord {
  const plain = review && !review.swap && !review.approval && !review.revoke && !review.conversion && (!review.token || (review.token.trusted && review.token.symbol));
  return {
    line: cardLine(entry, status),
    status: status ? statusLine(entry, status) : "",
    ...(plain ? { amount: { value: review.token ? review.token.amount : review.amountEth, unit: review.token?.symbol ?? "ETH" } } : {}),
  };
}

/** "Pays in 7 s", counting down to an automatic payment's `payAt`. */
export function payIn(payAt: number, now: number): string {
  const s = Math.max(0, Math.ceil((payAt - now) / 1000));
  return s > 0 ? `Pays in ${s} s` : "Paying now";
}

/** "4:32 left", counting down to `expiresAt`. */
export function timeLeft(expiresAt: number, now: number): string {
  const s = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} left`;
}
