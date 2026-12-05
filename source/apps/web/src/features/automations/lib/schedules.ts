/**
 * "My schedules": the permissions the user granted in MetaMask (WalletAutomations.schedules()), with
 * Revoke (MetaMask confirms it), Copy claim link (anyone with it can claim, always to the payee) and Pay
 * now (only when this app's own key may pay, the permission is live and names one recipient).
 *
 * Pay now runs only from a click on this page: no agent tool reaches it. The app's key pays inside the permission MetaMask granted; the DelegationManager
 * and the permission's rules decide, and the payment is simulated before it is sent.
 */
import type { LocalAccount } from "viem";
import type { Address, Hex } from "#packages/core/wallet/index.js";
import type { DelegationRedeemer, Execution } from "#packages/adapters/wallets/session/delegation-redeemer.js";
import type { SessionKeyStore } from "#packages/adapters/wallets/session/session-key.js";
import type {
  AutomationAsset,
  GrantedPermissionInfo,
  ScheduleView,
} from "#packages/core/automations/index.js";
import { everyText, formatDuration } from "#packages/core/automations/index.js";
import { verifyGrant, type GrantRequest, type GrantResponse } from "#packages/core/permissions/index.js";
import type { DelegationFrameworkConfig } from "#packages/shared/config/delegation.js";
import {
  amountText,
  executionFor,
  keyGasMessage,
  outcomeMessage,
  payErrorMessage,
  paymentFeeWei,
  PAYMENT_GAS_BUDGET,
  TICKET_PAYMENT_GAS_BUDGET,
  streamReleased,
  streamTermsOf,
  type KeyPayOutcome,
  type PayMessage,
  type StreamTerms,
} from "@/features/automations/lib/permission-pay";
import { shortAddress, shortDate } from "@/lib/format";



/** A schedule the user can still revoke (an ended or revoked one needs nothing). A ticket is cancelled instead. */
export function canRevoke(s: ScheduleView): boolean {
  if (s.ticket) return false;
  return s.status === "active" || s.status === "not_started" || s.status === "unknown";
}

/** A ticket inside a spend limit that can still pay: Cancel (no MetaMask screen). */
export function canCancelTicket(s: ScheduleView): boolean {
  return s.ticket !== undefined && (s.status === "active" || s.status === "not_started");
}

/** A claim link is worth sharing only while its permission can still pay (not ended or revoked). */
export function canShareClaimLink(s: ScheduleView): boolean {
  return s.claimLink !== undefined && (s.status === "active" || s.status === "not_started");
}

/** Pay now: this app's key may pay, the permission is live, and the app read its asset, amount and one recipient. */
export function canPayNow(s: ScheduleView): boolean {
  const p = s.permission;
  // A ticket names "anyone" as its delegate: the app's key pays it like a claim, within the ticket's own rules.
  if (s.ticket) return s.status === "active" && p.payees.length === 1 && p.asset.kind !== "unknown" && p.amount !== null && p.amount > 0n;
  if (!s.delegateIsAppKey || s.status !== "active" || p.payees.length !== 1 || p.asset.kind === "unknown") return false;
  if (p.amount === null || p.amount <= 0n) return false;
  if (p.kind === "periodic") return true;
  return p.kind === "stream" && p.amountPerSecond !== null && p.startTime !== null;
}

/**
 * A permission at a glance, for its row: the amount, how often and when it is next due, and which
 * period it is in. Read from what MetaMask signed; null parts were not readable.
 */
export function scheduleGlance(p: GrantedPermissionInfo, nowS: number): { amount: string | null; line: string; period: { at: number; of: number } | null } {
  const amount = p.asset.kind !== "unknown" && p.amount !== null ? amountText(p.asset, p.amount) : null;
  const until = p.expiry !== null ? `until ${shortDate(1000 * p.expiry)}` : "";
  const join = (...parts: string[]) => parts.filter(Boolean).join(" · ");
  const start = p.startTime;
  if (p.kind === "periodic" && p.periodSeconds !== null && p.periodSeconds > 0 && start !== null && p.expiry !== null) {
    const period = p.periodSeconds;
    const count = Math.ceil((p.expiry - start) / period);
    if (count <= 1) return { amount, line: join("Once", nowS < start ? `due ${shortDate(1000 * start)}` : until), period: null };
    const at = nowS < start ? 0 : Math.min(count, Math.floor((nowS - start) / period) + 1);
    const next = start + at * period;
    const every = everyText(period) ?? formatDuration(period);
    return { amount, line: join(`Every ${every}`, nowS < start ? `first due ${shortDate(1000 * start)}` : next < p.expiry ? `next due ${shortDate(1000 * next)}` : until), period: { at, of: count } };
  }
  if (p.kind === "stream") return { amount, line: join("Paid out over time", until), period: null };
  if (p.kind === "allowance") return { amount, line: join("Budget", until), period: null };
  return { amount, line: until, period: null };
}





/* ------------------------------------------------------------------ Pay now */

export const PAY_NOT_POSSIBLE_MESSAGE =
  "This schedule cannot be paid from here: only a live permission for this app's own key with one recipient can. Nothing was sent.";
export const APP_KEY_UNREADABLE =
  "The app's own key in this browser could not be read, so it cannot pay. Nothing was sent; remove the key in Settings, Automatic payments, then grant the permission again.";
export const APP_KEY_MISSING_MESSAGE =
  "This browser does not have the app key this permission was granted to, so it cannot pay. Nothing was sent; revoke it, then ask the assistant for a new one.";
export const GRANT_MISMATCH_MESSAGE =
  "What MetaMask granted does not match what the app asked for, so the app will not pay with it. Nothing was sent; use Revoke to turn it off.";
export const NOTHING_RELEASED_MESSAGE =
  "Nothing new has been released by this stream since the last payment, so nothing was sent. Try again later.";
export const KEY_BALANCE_UNREACHABLE =
  "Could not reach the network to check the app key's balance, so nothing was sent. Check your internet connection, then try again.";

export interface PayNowDeps {
  /** The connected account (the permission's account). */
  readonly account: Address;
  readonly chainId: number;
  readonly framework: DelegationFrameworkConfig;
  readonly keys: Pick<SessionKeyStore, "load">;
  readonly redeemer: Pick<DelegationRedeemer, "redeem" | "balance" | "gasPrice">;
  /** Simulate and send from the key without a checked grant (streams, permissions this app did not request). */
  readonly redeemRaw: (p: {
    readonly signer: LocalAccount;
    readonly delegationManager: Address;
    readonly context: Hex;
    readonly execution: Execution;
  }) => Promise<KeyPayOutcome>;
  /** What the app asked MetaMask for, for a periodic permission this app requested. */
  readonly grantRequestOf: (permissionId: Hex) => GrantRequest | undefined;
  /** What a stream already paid out; null when it could not be read. */
  readonly streamSpent: (terms: StreamTerms, s: ScheduleView) => Promise<bigint | null>;
  /** Unix seconds. */
  readonly nowSeconds: () => number;
  /** The fix when the key holds too little ETH for the fee ("Send it a little ETH in Settings, Automatic payments, then try again."). */
  readonly fundHint: string;
}

/** What MetaMask granted, in the form verifyGrant reads. */
export function grantResponseOf(p: GrantedPermissionInfo): GrantResponse {
  return {
    chainId: p.chainId,
    ...(p.account ? { from: p.account } : {}),
    to: p.delegate,
    delegationManager: p.delegationManager,
    context: p.context,
    delegations: p.delegations,
    delegationHash: p.permissionId,
  };
}

/**
 * How much Pay now pays: one period's amount, or what a stream has released and not paid yet. A
 * stream's rule is read from the signed delegation; when it cannot be found, the rate the app read
 * is used without the initial amount, which can only pay less.
 */
export async function payAmountNow(
  s: ScheduleView,
  nowSeconds: number,
  spentOf: (terms: StreamTerms) => Promise<bigint | null>,
): Promise<{ readonly amount: bigint } | { readonly message: PayMessage }> {
  const p = s.permission;
  if (p.kind === "periodic" && p.amount !== null) return { amount: p.amount };
  if (p.kind !== "stream" || p.asset.kind === "unknown" || p.amount === null || p.amountPerSecond === null || p.startTime === null) {
    return { message: { tone: "negative", text: PAY_NOT_POSSIBLE_MESSAGE } };
  }
  const terms = streamTermsOf(p.delegations[0], p.asset, { maxAmount: p.amount, amountPerSecond: p.amountPerSecond });
  const released = streamReleased(terms ?? { initialAmount: 0n, maxAmount: p.amount, amountPerSecond: p.amountPerSecond, startTime: p.startTime }, nowSeconds);
  const spent = terms ? ((await spentOf(terms)) ?? 0n) : 0n;
  const available = released - spent;
  return available > 0n ? { amount: available } : { message: { tone: "caution", text: NOTHING_RELEASED_MESSAGE } };
}

/** Pays one schedule now with this app's key. Never throws: every outcome is a message for the row. */
export async function payScheduleNow(s: ScheduleView, deps: PayNowDeps): Promise<PayMessage> {
  if (!canPayNow(s)) return { tone: "negative", text: PAY_NOT_POSSIBLE_MESSAGE };
  const p = s.permission;
  const asset = p.asset as AutomationAsset;
  const payee = p.payees[0]!;
  let key: Awaited<ReturnType<SessionKeyStore["load"]>>;
  try {
    key = await deps.keys.load(deps.account, deps.chainId);
  } catch {
    return { tone: "negative", text: APP_KEY_UNREADABLE };
  }
  if (!key || (!s.ticket && key.address.toLowerCase() !== s.delegate.toLowerCase())) return { tone: "negative", text: APP_KEY_MISSING_MESSAGE };
  const signer = key.signer;
  let amount: bigint;
  try {
    const found = await payAmountNow(s, deps.nowSeconds(), (terms) => deps.streamSpent(terms, s));
    if ("message" in found) return found.message;
    amount = found.amount;
    const [balance, gasPrice] = await Promise.all([deps.redeemer.balance(key.address), deps.redeemer.gasPrice()]);
    const gas = s.ticket ? TICKET_PAYMENT_GAS_BUDGET : PAYMENT_GAS_BUDGET;
    if (balance < paymentFeeWei(gasPrice, gas)) return { tone: "negative", text: keyGasMessage(balance, gasPrice, deps.fundHint, gas) };
  } catch {
    return { tone: "negative", text: KEY_BALANCE_UNREACHABLE };
  }
  const execution = executionFor(asset, payee, amount);
  const request = p.kind === "periodic" ? deps.grantRequestOf(s.permissionId) : undefined;
  try {
    let outcome: KeyPayOutcome;
    if (request) {
      // The app asked for this permission: it pays only if what MetaMask signed is that request or narrower.
      const verified = verifyGrant(request, grantResponseOf(p), deps.framework);
      if (!verified.ok) return { tone: "negative", text: GRANT_MISMATCH_MESSAGE };
      outcome = await deps.redeemer.redeem(signer, verified.grant, execution);
    } else {
      outcome = await deps.redeemRaw({ signer, delegationManager: p.delegationManager, context: p.context, execution });
    }
    return outcomeMessage(outcome, `${amountText(asset, amount)} to ${shortAddress(payee)}`);
  } catch (err) {
    return { tone: "negative", text: payErrorMessage(err) };
  }
}
