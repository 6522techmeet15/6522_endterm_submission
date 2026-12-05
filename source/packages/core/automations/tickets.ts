/**
 * Tickets: a scheduled payment inside the user's spend limit (the M3 agent_spend_limit grant), signed by
 * the app's own key instead of a new MetaMask permission, so it needs no MetaMask screen.
 *
 * A ticket is one more delegation in front of the spend limit, from the app key to "anyone"
 * (ANY_DELEGATE, as a claim link), with rules that can only narrow it: this payee only, a plain ETH
 * transfer, only from its start and only before its end, and either at most this amount once (a scheduled
 * payment) or at most this amount each period (a recurring one, with its own period rule). The DelegationManager
 * checks the ticket's rules and the spend limit's rules on every payment, so a ticket cannot add a
 * payee, go past the limit's cap or outlive it, and a key other than the app key cannot make one
 * (Sepolia run 2026-11-29, E:\eth\budget-tickets-experiment\RESULTS.md).
 *
 * Pure: the rules' bytes, and whether a payment fits a spend limit next to the tickets already made
 * under it. Signing is adapters/wallets/session/delegation-redeemer.ts `ticketContext`.
 */
import { getAddress } from "viem";
import type { Address, Hex } from "../wallet/types.js";
import type { DecodedCaveat, Grant } from "../permissions/grant.js";
import type { DelegationFrameworkConfig } from "../../shared/config/delegation.js";

export interface TicketTerms {
  readonly payee: Address;
  /** Wei (ETH only for now): the one payment, or the most per period of a recurring ticket. */
  readonly amount: bigint;
  /** Recurring: the ticket's own period (its periods start at startTime). Absent: it pays once. */
  readonly periodSeconds?: number;
  /** Unix seconds: the first second it can be paid. */
  readonly startTime: number;
  /** Unix seconds: from this second it can no longer be paid. */
  readonly expiry: number;
}

/** The spend limit's terms the fit check needs (from the verified grant). */
export type TicketBudget = Pick<Grant, "asset" | "periodAmount" | "periodSeconds" | "startTime" | "expiry" | "payees">;

/** A ticket already made under the same spend limit and not cancelled (paid or not: a paid one used its period). */
export type PromisedTicket = Pick<TicketTerms, "amount" | "startTime" | "expiry" | "periodSeconds">;

/** Why a payment cannot be a ticket under this spend limit (the service words it). */
export type TicketMisfit = "not_eth" | "not_a_payee" | "starts_before" | "ends_after" | "over_period_amount" | "adds_up_over" | "over_promised";

export type TicketFit = { readonly ok: true } | { readonly ok: false; readonly why: TicketMisfit };

/** The ticket's rules, in signing order. Throws RangeError for terms no ticket can have (checked before by `ticketFits`). */
export function ticketCaveats(framework: DelegationFrameworkConfig, t: TicketTerms): DecodedCaveat[] {
  if (t.amount <= 0n || !Number.isSafeInteger(t.startTime) || t.startTime < 1 || !Number.isSafeInteger(t.expiry) || t.expiry <= t.startTime) {
    throw new RangeError("ticket terms out of range");
  }
  if (t.periodSeconds !== undefined && (!Number.isSafeInteger(t.periodSeconds) || t.periodSeconds <= 0)) throw new RangeError("ticket period out of range");
  const e = framework.enforcers;
  // TimestampEnforcer allows strictly after its first value and strictly before its second.
  const window = { enforcer: e.TimestampEnforcer, terms: `0x${word(BigInt(t.startTime - 1), 16)}${word(BigInt(t.expiry), 16)}` as Hex, args: "0x" as Hex };
  if (t.periodSeconds !== undefined) {
    return [
      { enforcer: e.AllowedTargetsEnforcer, terms: getAddress(t.payee).toLowerCase() as Hex, args: "0x" },
      { enforcer: e.ExactCalldataEnforcer, terms: "0x", args: "0x" },
      // Its own period rule, counted under the ticket's hash: at most `amount` in each of its periods, from its start.
      { enforcer: e.NativeTokenPeriodTransferEnforcer, terms: `0x${word(t.amount, 32)}${word(BigInt(t.periodSeconds), 32)}${word(BigInt(t.startTime), 32)}`, args: "0x" },
      window,
    ];
  }
  return [
    { enforcer: e.AllowedTargetsEnforcer, terms: getAddress(t.payee).toLowerCase() as Hex, args: "0x" },
    { enforcer: e.ValueLteEnforcer, terms: `0x${word(t.amount, 32)}`, args: "0x" },
    // A plain transfer: no call into the payee, whatever the spend limit's own rules say.
    { enforcer: e.ExactCalldataEnforcer, terms: "0x", args: "0x" },
    { enforcer: e.LimitedCallsEnforcer, terms: `0x${word(1n, 32)}`, args: "0x" },
    window,
  ];
}

/**
 * Whether the payment can be a ticket under this spend limit: ETH, a listed payee, inside the limit's
 * dates, and, in every period of the limit it touches, no more than the period amount together with the
 * tickets already promised there. Each ticket counts the most it could take in that period: its amount
 * times how many of its own periods overlap it (a one-off ticket has one, its whole time to pay; a weekly
 * ticket whose weeks do not line up with the limit's can be paid twice in one of the limit's weeks). This
 * is cautious on purpose: the chain refuses a payment over the cap, so a ticket the app made must never
 * depend on another one not being claimed. Automatic payments share the cap and are not counted.
 */
export function ticketFits(budget: TicketBudget, promised: readonly PromisedTicket[], t: TicketTerms): TicketFit {
  if (budget.asset.kind !== "native") return { ok: false, why: "not_eth" };
  if (!budget.payees.some((p) => p.toLowerCase() === t.payee.toLowerCase())) return { ok: false, why: "not_a_payee" };
  if (t.startTime < budget.startTime) return { ok: false, why: "starts_before" };
  if (t.expiry > budget.expiry) return { ok: false, why: "ends_after" };
  if (t.amount > budget.periodAmount) return { ok: false, why: "over_period_amount" };
  const period = Math.max(1, budget.periodSeconds);
  const at = (s: number) => Math.max(0, Math.floor((s - budget.startTime) / period));
  let alone = true;
  for (let i = at(t.startTime); i <= at(Math.max(t.startTime, t.expiry - 1)); i++) {
    const own = t.amount * BigInt(paymentsIn(budget, t, i));
    if (own > budget.periodAmount) return { ok: false, why: "adds_up_over" };
    let sum = own;
    for (const p of promised) sum += p.amount * BigInt(paymentsIn(budget, p, i));
    if (sum > budget.periodAmount) alone = false;
  }
  return alone ? { ok: true } : { ok: false, why: "over_promised" };
}

/** The most payments a ticket can make inside the limit's period `i`: how many of its own periods overlap it. */
function paymentsIn(budget: TicketBudget, t: PromisedTicket, i: number): number {
  const period = Math.max(1, budget.periodSeconds);
  const from = Math.max(budget.startTime + i * period, t.startTime);
  const to = Math.min(budget.startTime + (i + 1) * period, t.expiry);
  if (from >= to) return 0;
  const own = t.periodSeconds !== undefined && t.periodSeconds > 0 ? t.periodSeconds : Math.max(1, t.expiry - t.startTime);
  return Math.floor((to - 1 - t.startTime) / own) - Math.floor((from - t.startTime) / own) + 1;
}

function word(n: bigint, bytes: number): string {
  return n.toString(16).padStart(bytes * 2, "0");
}

/** What the claim page needs to tell a ticket from a repeating permission: the leaf allows exactly one use. */
export function isOnceOnly(framework: DelegationFrameworkConfig, caveats: readonly DecodedCaveat[]): boolean {
  const limited = framework.enforcers.LimitedCallsEnforcer.toLowerCase();
  return caveats.some((c) => c.enforcer.toLowerCase() === limited && /^0x0*1$/.test(c.terms));
}
