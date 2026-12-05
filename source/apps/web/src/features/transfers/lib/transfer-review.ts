/** What the transfer card says. Every value comes from the controller's review, never from model text. */
import type { ProposalState, TransferReview } from "#packages/core/controller/index.js";
import type { IntentField } from "#packages/core/intent/index.js";
import { shortAddress } from "../../../lib/format.js";
import type { Step, Tone } from "../../../lib/utils.js";

const STATE_LABELS: Readonly<Record<ProposalState, string>> = {
  awaiting_user_approval: "Waiting for you",
  auto_authorised: "Pays automatically",
  session_signing: "Paying automatically",
  approved: "Approved",
  wallet_requested: "In your wallet",
  submitted: "Sent",
  confirmed: "Confirmed",
  reverted: "Reverted",
  rejected_by_user: "Rejected in your wallet",
  rejected_by_checks: "Blocked",
  cancelled: "Cancelled",
  failed: "Failed",
  invalidated: "Stopped",
  expired: "Expired",
};

export const STATE_TONES: Readonly<Record<ProposalState, Tone>> = {
  awaiting_user_approval: "caution",
  auto_authorised: "accent",
  session_signing: "accent",
  approved: "accent",
  wallet_requested: "accent",
  submitted: "accent",
  confirmed: "positive",
  reverted: "negative",
  rejected_by_user: "neutral",
  rejected_by_checks: "negative",
  cancelled: "neutral",
  failed: "negative",
  invalidated: "negative",
  expired: "neutral",
};

const IN_PROGRESS: ReadonlySet<ProposalState> = new Set(["approved", "wallet_requested", "submitted", "auto_authorised", "session_signing"]);

export const isWaiting = (r: TransferReview): boolean => r.state === "awaiting_user_approval";
export const isInProgress = (r: TransferReview): boolean => IN_PROGRESS.has(r.state);
export const isFinal = (r: TransferReview): boolean => !isWaiting(r) && !isInProgress(r);

export function stateLabel(state: ProposalState): string {
  return STATE_LABELS[state];
}

/** Short name for the asset: the trusted label, or a plain statement that there is none. */
export function assetUnit(review: TransferReview): string {
  if (!review.token) return "ETH";
  return review.token.trusted && review.token.symbol ? review.token.symbol : "unlisted token";
}

export function amountText(review: TransferReview): string {
  return review.token ? review.token.amount : review.amountEth;
}

/** "0.05 ETH", or for a dollar amount paid in ETH "$10.00 (0.0033… ETH)". */
export function amountPhrase(review: TransferReview): string {
  const plain = `${amountText(review)} ${assetUnit(review)}`;
  return review.conversion ? `$${review.conversion.usd} (${plain})` : plain;
}

export type SwapSide = NonNullable<TransferReview["swap"]>["tokenIn"];
export const sideUnit = (side: SwapSide): string => (side.native ? "ETH" : side.trusted && side.symbol ? side.symbol : "unlisted token");
export const approvalUnit = (approval: NonNullable<TransferReview["approval"]>): string =>
  approval.token.trusted && approval.token.symbol ? approval.token.symbol : "unlisted token";
/** For a revoke: who loses the permission, by contact name when there is one. */
export const spenderText = (review: TransferReview): string => review.recipientName ?? shortAddress(review.recipient);

/** What moves, in one phrase: for the chat notice ("checked a swap of …") and labels. */
export function reviewSummary(review: TransferReview): string {
  const swap = review.swap;
  if (swap) {
    return swap.mode === "exact_input"
      ? `a swap of ${swap.amountIn} ${sideUnit(swap.tokenIn)} for at least ${swap.minAmountOut} ${sideUnit(swap.tokenOut)}`
      : `a swap of at most ${swap.maxAmountIn} ${sideUnit(swap.tokenIn)} for ${swap.amountOut} ${sideUnit(swap.tokenOut)}`;
  }
  if (review.approval) return `permission for Uniswap to take ${review.approval.amount} ${approvalUnit(review.approval)}`;
  if (review.revoke) return `removing ${spenderText(review)}'s permission to take your ${assetUnit(review)}`;
  return `a transfer of ${amountPhrase(review)} to ${review.recipientName ?? shortAddress(review.recipient)}`;
}

/** The row title in Activity. */
export function reviewTitle(review: TransferReview): string {
  const swap = review.swap;
  if (swap) {
    return swap.mode === "exact_input"
      ? `Swap ${swap.amountIn} ${sideUnit(swap.tokenIn)} for ≥ ${swap.minAmountOut} ${sideUnit(swap.tokenOut)}`
      : `Swap ≤ ${swap.maxAmountIn} ${sideUnit(swap.tokenIn)} for ${swap.amountOut} ${sideUnit(swap.tokenOut)}`;
  }
  if (review.approval) return `Allow Uniswap: ${review.approval.amount} ${approvalUnit(review.approval)}`;
  if (review.revoke) return `Revoke ${assetUnit(review)} approval: ${spenderText(review)}`;
  return `${amountPhrase(review)} to ${review.recipientName ?? shortAddress(review.recipient)}`;
}

export function reviewKind(review: TransferReview): string {
  if (review.swap) return "Swap";
  if (review.approval) return "Allow Uniswap";
  if (review.revoke) return "Revoke approval";
  return review.token ? "Send token" : "Send ETH";
}

/** "swap", "approval" or "transfer": the word the card's sentences use. */
function reviewNoun(review: TransferReview): string {
  if (review.swap) return "swap";
  if (review.approval) return "approval";
  if (review.revoke) return "revoke";
  return "transfer";
}

/** Why a transaction that was included can still fail, and what to do, by kind. */
function revertedHelp(review: TransferReview): string {
  if (review.swap) {
    return "Nothing was swapped, but the network fee was still paid. Usually the price moved past your limit or the swap's time limit passed. Ask the assistant to propose the swap again for a fresh price.";
  }
  if (review.revoke) {
    return "The approval was not removed, but the network fee was still paid. The token contract refused approve(spender, 0). List your approvals again to see whether it is still there.";
  }
  if (review.approval) {
    return "Nothing was approved, but the network fee was still paid. The token contract refused it. Try once more; if it fails again, do not use this token.";
  }
  if (review.token) {
    return "Nothing was transferred, but the network fee was still paid. The token contract refused the transfer; some tokens can be paused or block addresses. Check the token and the recipient before trying again.";
  }
  return "Nothing was transferred, but the network fee was still paid. The recipient is probably a contract that refuses ETH. Check the recipient's address before trying again.";
}

export function allConfirmed(review: TransferReview, confirmed: ReadonlySet<IntentField>): boolean {
  return review.requiredConfirmations.every((c) => confirmed.has(c.field));
}

/** Card lines that come from the intent layer; the card shows them as "where these values came from". */
export const SOURCE_CHECKS = new Set(["recipient_source", "amount_source", "asset_source"]);

function failedMessages(review: TransferReview): string[] {
  return review.checks.filter((c) => c.status === "fail" && !SOURCE_CHECKS.has(c.id)).map((c) => c.message);
}

function warningMessages(review: TransferReview): string[] {
  const sourceMessages = new Set(review.checks.filter((c) => SOURCE_CHECKS.has(c.id)).map((c) => c.message));
  const failed = new Set(failedMessages(review));
  const warned = [...review.checks.filter((c) => c.status === "warn" && !SOURCE_CHECKS.has(c.id)).map((c) => c.message), ...review.warnings];
  return [...new Set(warned)].filter((m) => !sourceMessages.has(m) && !failed.has(m));
}

export interface Verdict {
  readonly tone: Tone;
  readonly title: string;
  readonly body?: string;
  readonly items: readonly string[];
}

/** One sentence that answers "can I approve this?", with the reasons when the answer is not yes. */
export function transferVerdict(review: TransferReview, confirmed: ReadonlySet<IntentField>): Verdict {
  const error = review.error?.message;
  // The error's message, then its reasons (the failed checks of the last check before sending).
  const errorItems = error ? [error, ...(review.error?.details ?? [])] : [];
  const noun = reviewNoun(review);
  switch (review.state) {
    case "rejected_by_checks": {
      const failed = failedMessages(review);
      return {
        tone: "negative",
        title: `ETHPS blocked this ${noun}`,
        body: "It failed a safety check, so it cannot be sent. Each reason below says what to do.",
        items: failed.length ? failed : errorItems,
      };
    }
    case "awaiting_user_approval": {
      const items = warningMessages(review);
      const pasted = pastedWarning(review);
      if (pasted) items.push(pasted);
      if (!allConfirmed(review, confirmed)) items.push(...tickReasons(review));
      if (review.needsTokenAcknowledgement) items.push("This token is not on the trusted list. Confirm it below.");
      // Automatic payments are on but this one needs the user: say why, without making it a warning.
      const notAutomatic = review.execution?.mode === "manual" && review.execution.reasons[0] ? { body: `Not paid automatically: ${review.execution.reasons[0]}` } : {};
      if (items.length) {
        return { tone: "caution", title: items.length === 1 ? "Check 1 thing before you approve" : `Check ${items.length} things before you approve`, ...notAutomatic, items };
      }
      const passed = review.checks.filter((c) => c.status === "pass" && !SOURCE_CHECKS.has(c.id)).length;
      return { tone: "positive", title: `Ready to approve: all ${passed} safety checks passed`, ...notAutomatic, items: [] };
    }
    case "auto_authorised":
      return {
        tone: "accent",
        title: "Pays automatically under your permission",
        body: "When the assistant's reply ends, the app's session key pays this inside the limit you granted in MetaMask. Every check runs again first. You can still cancel it.",
        items: [],
      };
    case "session_signing":
      return { tone: "accent", title: "Paying automatically", body: "The session key is sending it inside your MetaMask permission.", items: [] };
    case "approved":
    case "wallet_requested":
      return { tone: "accent", title: "Confirm it in your wallet", body: "Check that your wallet shows the same amount and address.", items: [] };
    case "submitted":
      return { tone: "accent", title: "Sent, waiting for the network", body: "It is not final until it is included in a block.", items: [] };
    case "confirmed":
      if (review.execution?.mode === "automatic") {
        return { tone: "positive", title: "Paid automatically", body: `Under your MetaMask permission${review.receipt ? `, included in block ${review.receipt.blockNumber}` : ""}.`, items: [] };
      }
      return { tone: "positive", title: "Confirmed on chain", ...(review.receipt ? { body: `Included in block ${review.receipt.blockNumber}.` } : {}), items: [] };
    case "reverted":
      return { tone: "negative", title: "Failed on chain", body: revertedHelp(review), items: [] };
    case "rejected_by_user":
      return { tone: "neutral", title: "You rejected it in your wallet", body: "Nothing was sent. If that was a mistake, ask the assistant to propose it again.", items: [] };
    case "cancelled":
      return { tone: "neutral", title: "Cancelled", body: "Nothing was sent.", items: errorItems };
    case "expired":
      // The stored reason (e.g. "from before the page was reloaded") beats the generic one.
      if (error) return { tone: "neutral", title: "Expired", body: "Nothing was sent.", items: errorItems };
      return { tone: "neutral", title: "Expired", body: "It was not approved in time, so nothing was sent. Ask the assistant to propose it again.", items: [] };
    case "invalidated":
      return { tone: "negative", title: "Stopped before sending", body: "Nothing was sent.", items: errorItems };
    case "failed":
      return { tone: "negative", title: "Could not be sent", items: errorItems };
  }
}

/** Why the card asks for ticks, from the sources of the values that need them. */
function tickReasons(review: TransferReview): string[] {
  const kinds = new Set(review.provenance.filter((p) => p.decision === "confirm").flatMap((p) => p.sources.map((s) => s.kind)));
  const out: string[] = [];
  if (kinds.has("reading")) out.push("Your message changed its own request, so ETHPS could not check how the assistant combined your values. Check the recipient and the amount, then tick below.");
  else if (kinds.has("computed")) out.push("The amount is not in your words: the assistant wrote a formula from them and ETHPS did the maths. Check that the formula is what you meant, then tick below.");
  if (kinds.has("document")) out.push("Some values come from a document, not from you. Check each one and tick it below.");
  return out.length ? out : ["Some values are not in your own words. Check each one and tick it below."];
}

/**
 * The warning a card keeps while it waits whenever its recipient, its amount or the request itself came from pasted
 * text (an email, a message): it names which, from the layer's provenance, so the user checks them against where
 * the text came from. A pasted value needs no tick: this warning is all the card asks. Null when nothing came from
 * pasted text.
 */
export function pastedWarning(review: Pick<TransferReview, "provenance" | "pastedRequest">): string | null {
  const pasted = review.provenance.filter((p) => p.decision === "confirm" && p.sources.some((s) => s.kind === "pasted")).map((p) => p.field);
  // A swap's two assets are named together when both were pasted.
  const tokens = pasted.includes("pay") && pasted.includes("receive") ? ["the tokens"] : pasted.includes("pay") ? ["the token paid"] : pasted.includes("receive") ? ["the token bought"] : [];
  const names = [...(pasted.includes("recipient") ? ["the recipient"] : []), ...(pasted.includes("amount") ? ["the amount"] : []), ...tokens];
  const plural = names.length > 1 || names[0] === "the tokens";
  const joined = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
  const what = joined ? `${joined[0]!.toUpperCase()}${joined.slice(1)} ${plural ? "come" : "comes"}` : null;
  if (review.pastedRequest !== undefined) {
    return `You pasted this request; you did not type it. ${what ? `${what} from that pasted text. ` : ""}Pasted text can be from anyone: check it against where it came from before you approve.`;
  }
  return what ? `${what} from text you pasted, not from what you typed. Check ${plural ? "them" : "it"} against where the text came from before you approve.` : null;
}

/** The assistant's reading of a changed request, when it decided both values: the card asks about the pair once. */
export function pairedReading(review: TransferReview): { readonly quote: string; readonly workedOut: boolean; readonly formula?: string } | null {
  const reading = review.provenance.filter((p) => p.decision === "confirm" && p.sources.some((s) => s.kind === "reading"));
  if (!reading.some((p) => p.field === "recipient") || !reading.some((p) => p.field === "amount")) return null;
  const source = reading.flatMap((p) => p.sources).find((s) => s.kind === "reading");
  const amountSources = reading.find((p) => p.field === "amount")?.sources ?? [];
  const amount = amountSources.find((s) => s.kind === "reading");
  // The formula compute_amount worked the amount out with, when there is one.
  const computed = amountSources.find((s) => s.kind === "computed");
  if (source?.kind !== "reading") return null;
  return {
    quote: source.quote,
    workedOut: amount?.kind === "reading" && amount.workedOut,
    ...(computed?.kind === "computed" ? { formula: computed.formula } : {}),
  };
}

const STEP_LABELS = ["Checked", "Your approval", "Your wallet", "On chain"] as const;
/** An automatic payment: the user's permission replaces the click, the session key replaces the wallet's prompt. */
const AUTO_STEP_LABELS = ["Checked", "Your permission", "Session key", "On chain"] as const;

/** The four steps every transfer goes through, and where this one stands. */
export function transferSteps(review: TransferReview): Step[] {
  const labels = review.execution?.mode === "automatic" ? AUTO_STEP_LABELS : STEP_LABELS;
  const at = (done: number, current: number | null, failed: number | null): Step[] =>
    labels.map((label, i) => ({ label, status: i < done ? "done" : i === failed ? "failed" : i === current ? "current" : "todo" }));
  switch (review.state) {
    case "auto_authorised":
    case "session_signing":
      return at(2, 2, null);
    case "rejected_by_checks":
      return at(0, null, 0);
    case "awaiting_user_approval":
      return at(1, 1, null);
    case "approved":
    case "wallet_requested":
      return at(2, 2, null);
    case "submitted":
      return at(3, 3, null);
    case "confirmed":
      return at(4, null, null);
    case "reverted":
      return at(3, null, 3);
    case "rejected_by_user":
    case "failed":
      return at(2, null, 2);
    case "cancelled":
    case "expired":
    case "invalidated":
      return at(1, null, 1);
  }
}
