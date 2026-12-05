import type { Address, Hex } from "../wallet/types.js";
import type { FieldProvenance } from "../intent/layer.js";
import { c, type CheckResult } from "./checks.js";
import { grantCovers, type Grant, type GrantAsset } from "../permissions/grant.js";

/**
 * Automatic (pre-authorised) payments: when may a transfer be paid without a click?
 *
 * Only when the user granted an on-chain permission in their own wallet that covers it, and every
 * rule below holds. Any rule that does not hold is not an error: the transfer becomes a normal
 * review card and the user approves it as before. The contracts enforce the permission's amount,
 * recipients and end date; these checks keep the app from even trying anything else, and add the
 * rules the contracts cannot know (who chose the values, what the conversation has read).
 *
 * Pure code: chain state and grants are read by the executor and passed in.
 */

/** Set by the user in the app's own settings, never by the model. */
export interface AutomationPolicy {
  /** The user turned automatic payments on in this app. */
  readonly enabled: boolean;
  /** Most automatic payments in any rolling hour, across all permissions. */
  readonly maxPerHour: number;
  /** Automation pauses for the conversation after this many refused or blocked requests. */
  readonly pauseAfterRefusals: number;
}

export const DEFAULT_AUTOMATION_POLICY: AutomationPolicy = Object.freeze({ enabled: false, maxPerHour: 5, pauseAfterRefusals: 3 });

/**
 * How long a payment made without a click waits before it is signed, shown on its card with "Don't send" (AU-008):
 * whatever let it through (a wrong yes from the intent judge included), the user sees what is about to be paid and
 * can stop it. Paths the user starts with their own click (paying held payments one by one) do not wait.
 */
export const AUTOMATIC_CANCEL_WINDOW_MS = 10_000;

/** What the executor read from the chain for one permission (fresh before every decision). */
export interface GrantLiveState {
  readonly revoked: boolean;
  readonly paused: boolean;
  /** Still available in the current period. */
  readonly available: bigint;
  readonly accountUpgraded: boolean;
  /** Pinned contracts whose code differs from the pinned hash. */
  readonly codeMismatches: readonly string[];
  /** Gas money on the session key. */
  readonly sessionBalance: bigint;
}

/** One payment the access layer wants to make automatically. */
export interface AutomaticPayment {
  readonly asset: GrantAsset;
  readonly to: Address;
  readonly amount: bigint;
}

/**
 * The only way the controller reaches a permission. Implemented in the adapters (MetaMask
 * Delegation Framework + session key); the controller stays vendor-free.
 */
export interface AutomaticExecutor {
  /**
   * A verified permission for this account, chain and asset, or null. With several, one that names
   * `to` and is valid now is preferred.
   */
  findGrant(account: Address, chainId: number, asset: GrantAsset, to?: Address): Promise<Grant | null>;
  liveState(grant: Grant): Promise<GrantLiveState>;
  /** Estimated fee for one redemption, in wei, paid by the session key. */
  estimatedFee(grant: Grant, payment: AutomaticPayment): Promise<bigint>;
  /** Simulates, then sends from the session key. Never sends what the simulation refuses. */
  pay(grant: Grant, payment: AutomaticPayment): Promise<AutomaticPayOutcome>;
  /**
   * Several payments in ONE transaction from the session key, all or nothing. Simulates first and
   * returns `refused` without sending if any of them does not fit. Optional: without it, payments
   * go one at a time.
   */
  payMany?(items: readonly { readonly grant: Grant; readonly payment: AutomaticPayment }[]): Promise<AutomaticPayOutcome>;
}

export type AutomaticPayOutcome =
  | { readonly status: "confirmed"; readonly hash: Hex; readonly blockNumber: bigint; readonly gasUsed: bigint }
  | { readonly status: "reverted"; readonly hash: Hex; readonly blockNumber: bigint; readonly gasUsed: bigint }
  | { readonly status: "refused"; readonly reason: string };

/**
 * Per-conversation state, kept by the trusted page. Power only drops by itself: reading outside
 * content or a run of refusals turns automation off for this conversation; only a new chat (a user
 * action) starts clean.
 */
export class ConversationGuard {
  #tainted: string | null = null;
  #refusals = 0;
  #payments: number[] = [];

  /** The conversation read a document, a web page, pasted text or an unlisted token's text. */
  taint(reason: string): void {
    this.#tainted ??= reason;
  }

  get taintReason(): string | null {
    return this.#tainted;
  }

  /** A request the access layer refused or a guardrail blocked in this conversation. */
  recordRefusal(): void {
    this.#refusals += 1;
  }

  get refusals(): number {
    return this.#refusals;
  }

  recordPayment(now: number): void {
    this.#payments.push(now);
  }

  paymentsInLastHour(now: number): number {
    this.#payments = this.#payments.filter((t) => now - t < 3_600_000);
    return this.#payments.length;
  }

  /** A new chat. Only the user starts one. */
  reset(): void {
    this.#tainted = null;
    this.#refusals = 0;
    this.#payments = [];
  }
}

export interface AutomationInput {
  readonly policy: AutomationPolicy;
  readonly guard: ConversationGuard;
  readonly kind: "native_transfer" | "erc20_transfer" | "other";
  /** ERC-20 only: the token is on the app's trusted list. */
  readonly tokenListed: boolean;
  readonly recipientSource: string;
  /** The recipient's address is in the user's address book (however the model wrote it). */
  readonly recipientIsContact: boolean;
  /** The user named a contact and this pays another address (checks.ts recipient_named_contact did not pass). */
  readonly namedContactConflict: boolean;
  readonly provenance: readonly FieldProvenance[];
  /** Ticks the card would ask for (document values). Any tick means a person must look. */
  readonly confirmationsNeeded: number;
  readonly payment: AutomaticPayment;
  readonly grant: Grant | null;
  readonly live: GrantLiveState | null;
  /** Automatic payments already under way for this permission and not yet counted on-chain. */
  readonly pendingAmount: bigint;
  /** An identical payment from this chat was paid or started already (controller identicalPaidInChat). */
  readonly identicalPaidHere: boolean;
  readonly estimatedFee: bigint | null;
  readonly nowMs: number;
}

/** Ids of the automatic-mode checks, in the order they are shown. */
export const AUTOMATION_CHECK_IDS = [
  "auto_enabled",
  "auto_action_kind",
  "auto_recipient",
  "auto_provenance",
  "auto_conversation",
  "auto_rate",
  "auto_once",
  "grant_found",
  "grant_live",
  "grant_code",
  "grant_covers",
  "grant_remaining",
  "session_gas",
] as const;

/**
 * A payment is paid without a click at most once per chat (AU-001): whatever the model proposed or the judge read, an
 * identical payment that was paid or started earlier in the chat makes this one a card.
 */
const PAID_ONCE_ALREADY = c(
  "auto_once",
  "fail",
  "Exactly this payment (same recipient, asset and amount) was already paid or started earlier in this chat, so it is not paid automatically again. Approve it yourself if you want to pay it twice.",
);

/** An automatic decision made before an identical payment was saved, turned into a card for the same reason. */
export function paidOnceAlready<T extends { readonly mode: "automatic" | "manual"; readonly checks: readonly CheckResult[]; readonly reasons: readonly string[] }>(decision: T): T {
  const checks = decision.checks.some((x) => x.id === "auto_once") ? decision.checks.map((x) => (x.id === "auto_once" ? PAID_ONCE_ALREADY : x)) : [...decision.checks, PAID_ONCE_ALREADY];
  return { ...decision, mode: "manual", checks, reasons: [...decision.reasons, PAID_ONCE_ALREADY.message] };
}

/**
 * Every rule for paying automatically. All must pass; a failure only means "ask the user".
 * Messages are written by code and shown on the card.
 */
export function automationChecks(input: AutomationInput): CheckResult[] {
  const out: CheckResult[] = [];
  const { policy, guard, grant, live, payment } = input;
  const nowS = Math.floor(input.nowMs / 1000);

  out.push(policy.enabled ? c("auto_enabled", "pass", "Automatic payments are on.") : c("auto_enabled", "fail", "Automatic payments are off in this app."));

  const kindOk = input.kind === "native_transfer" || (input.kind === "erc20_transfer" && input.tokenListed);
  out.push(
    kindOk
      ? c("auto_action_kind", "pass", "A transfer of ETH or a listed token.")
      : c("auto_action_kind", "fail", "Only ETH and listed-token transfers are paid automatically; swaps, approvals and unlisted tokens always need you."),
  );

  // Live membership only: a contact the user removed after the proposal was made no longer counts,
  // even though the name was resolved from the address book back then.
  out.push(
    input.namedContactConflict
      ? c("auto_recipient", "fail", "You named a contact, but this pays a different address, so it is not paid automatically. Check the address on its card before you approve it.")
      : input.recipientIsContact
      ? c("auto_recipient", "pass", "The recipient is one of your contacts.")
      : c("auto_recipient", "fail", "The recipient is not one of your contacts. Add them in Contacts to pay them automatically next time."),
  );

  const userChosen =
    input.confirmationsNeeded === 0 &&
    input.provenance.length > 0 &&
    input.provenance.every((p) => p.decision === "ok" && p.sources.length > 0 && p.sources.every((s) => s.kind === "user" || s.kind === "contact"));
  out.push(
    userChosen
      ? c("auto_provenance", "pass", "You typed the amount and named the contact yourself.")
      : c("auto_provenance", "fail", "A value did not come only from what you typed (a document, pasted text, the assistant's reading, or your whole balance)."),
  );

  const paused = guard.refusals >= policy.pauseAfterRefusals;
  out.push(
    guard.taintReason
      ? c("auto_conversation", "fail", `This chat read outside content (${guard.taintReason}); automatic payments are off for it. Start a new chat to turn them back on.`)
      : paused
        ? c("auto_conversation", "fail", `Paused after ${guard.refusals} refused or blocked requests in this chat. Start a new chat to turn automatic payments back on.`)
        : c("auto_conversation", "pass", "This chat has read no outside content."),
  );

  const recent = guard.paymentsInLastHour(input.nowMs);
  out.push(
    recent < policy.maxPerHour
      ? c("auto_rate", "pass", `${recent} of ${policy.maxPerHour} automatic payments used this hour.`)
      : c("auto_rate", "fail", `Already ${recent} automatic payments in the last hour (limit ${policy.maxPerHour}). Approve it yourself on the card, or wait until the hour has passed.`),
  );

  out.push(input.identicalPaidHere ? PAID_ONCE_ALREADY : c("auto_once", "pass", "No identical payment was paid or started earlier in this chat."));

  if (!grant) {
    out.push(c("grant_found", "fail", "No permission from your wallet covers this asset. Grant one on the permissions page to pay it automatically."));
    return out;
  }
  out.push(c("grant_found", "pass", "A permission from your wallet covers this asset."));

  if (!live) {
    out.push(c("grant_live", "fail", "Could not read the permission's state on-chain; this is usually a brief network problem. Approve it yourself on the card, or try again."));
    return out;
  }
  const liveProblems = [
    live.revoked ? "it was revoked" : null,
    live.paused ? "MetaMask's DelegationManager is paused" : null,
    live.accountUpgraded ? null : "your account is not a MetaMask smart account",
    nowS < grant.startTime ? "it has not started" : null,
    nowS >= grant.expiry ? "it has ended" : null,
  ].filter((x): x is string => x !== null);
  out.push(liveProblems.length ? c("grant_live", "fail", `The permission cannot be used: ${liveProblems.join(", ")}. Grant a new one on the permissions page, or approve this payment yourself.`) : c("grant_live", "pass", "The permission is active on-chain."));
  out.push(
    live.codeMismatches.length
      ? c("grant_code", "fail", `A permission contract does not have the expected code (${live.codeMismatches.join(", ")}), so automatic payments are off for safety. Approve it yourself on the card.`)
      : c("grant_code", "pass", "MetaMask's permission contracts have the pinned code."),
  );

  const notCovered = grantCovers(grant, payment, nowS);
  out.push(notCovered.length ? c("grant_covers", "fail", notCovered.join(" ")) : c("grant_covers", "pass", "The recipient and asset are in the permission."));

  const left = live.available - input.pendingAmount;
  out.push(
    payment.amount <= left
      ? c("grant_remaining", "pass", `Within this period's limit (${left} left before this payment).`)
      : c("grant_remaining", "fail", `Over this period's limit: ${left > 0n ? left : 0n} left, ${payment.amount} needed (smallest units). Approve it yourself on the card, or wait for the next period.`),
  );

  out.push(
    input.estimatedFee !== null && live.sessionBalance >= input.estimatedFee
      ? c("session_gas", "pass", "The session key has gas money for this payment.")
      : c("session_gas", "fail", "The session key has too little ETH for the network fee. Top it up on the permissions page."),
  );
  return out;
}

/** Plain-language reasons for a manual fallback (failed checks only). */
export function automationReasons(checks: readonly CheckResult[]): string[] {
  return checks.filter((x) => x.status === "fail").map((x) => x.message);
}
