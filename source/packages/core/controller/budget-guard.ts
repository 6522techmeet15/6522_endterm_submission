import { formatUnits } from "ethers";
import { swapMaxIn } from "../intent/swap.js";
import { budgetAsset, exceeded, totalsByAsset, type Budget, type BudgetAsset, type BudgetWindow, type Spend, type SpendLedger } from "../permissions/budgets.js";
import type { SpendingPolicy } from "../permissions/policy.js";
import type { TokenRegistry } from "../permissions/token-registry.js";
import { c, type CheckResult } from "../validation/checks.js";
import type { ProposalIntent, ProposalRecord } from "./proposal-store.js";
import type { UnsignedTransaction } from "../wallet/types.js";

/** One budget as the page and the assistant see it. Amounts are plain numbers as text ("1.5"). */
export interface BudgetUsage {
  /** "ETH" or the token's address. */
  readonly asset: BudgetAsset;
  /** "ETH", the listed token's symbol, or null for a token no longer on the trusted list. */
  readonly symbol: string | null;
  readonly window: BudgetWindow;
  readonly limit: string;
  readonly used: string;
  readonly left: string;
  /** When the oldest spending in the window leaves it and frees room (ISO time); null when nothing is used. */
  readonly nextReleaseAt: string | null;
}

/** What `spendsOf` needs from a proposal or an evaluation. */
export interface Spending {
  readonly intent: ProposalIntent;
  readonly transaction: UnsignedTransaction;
  readonly estimatedFeeWei: bigint | null;
  readonly automation?: ProposalRecord["automation"];
}

export interface BudgetGuardOptions {
  readonly policy: () => SpendingPolicy;
  readonly spends: SpendLedger;
  readonly tokens: TokenRegistry;
  readonly now: () => number;
}

const WINDOW_WORDS: Readonly<Record<BudgetWindow, { readonly adjective: string; readonly span: string }>> = {
  day: { adjective: "daily", span: "the last 24 hours" },
  week: { adjective: "weekly", span: "the last 7 days" },
};

/**
 * The spending budgets (#108) as the controller applies them: checked when a payment is proposed
 * (`check`), checked again and recorded in one synchronous step right before it goes to the wallet
 * (`reserve`), and taken back when nothing was sent (`settle`, on every state change).
 */
export class BudgetGuard {
  readonly #policy: () => SpendingPolicy;
  readonly #spends: SpendLedger;
  readonly #tokens: TokenRegistry;
  readonly #now: () => number;

  constructor(options: BudgetGuardOptions) {
    this.#policy = options.policy;
    this.#spends = options.spends;
    this.#tokens = options.tokens;
    this.#now = options.now;
  }

  #budgets(): readonly Budget[] {
    return this.#policy().budgets ?? [];
  }

  /**
   * What a payment takes from the budgets: the asset that leaves the account (the ETH actually paid
   * for a dollar amount, the most a swap may take), plus the network fee in ETH. An automatic payment's
   * fee is paid by the session key, not the account, so it does not count. Revokes take nothing.
   */
  spendsOf(p: Spending, options: { readonly fee?: boolean } = {}): Spend[] {
    const out: Spend[] = [];
    const intent = p.intent;
    // Taking a permission back must never be blocked by a budget, so a revoke's fee does not count.
    if (intent.kind === "erc20_revoke") return out;
    if (intent.kind === "native_transfer") out.push({ asset: "ETH", amount: p.transaction.value });
    else if (intent.kind === "erc20_transfer") out.push({ asset: budgetAsset(intent.token), amount: BigInt(intent.amountRaw) });
    else if (intent.kind === "uniswap_swap") out.push({ asset: budgetAsset(intent.tokenIn), amount: BigInt(swapMaxIn(intent)) });
    const fee = (options.fee ?? true) && p.automation?.mode !== "automatic" ? (p.estimatedFeeWei ?? 0n) : 0n;
    if (fee > 0n) out.push({ asset: "ETH", amount: fee, fee: true });
    return out;
  }

  /** Checks for a proposal (or several sent together): one per budget its assets fall under. */
  check(spends: readonly Spend[], what: "this" | "these" = "this"): CheckResult[] {
    const totals = totalsByAsset(spends);
    const fee = feeOf(spends);
    const out: CheckResult[] = [];
    for (const b of this.#budgets()) {
      const amount = totals.get(budgetAsset(b.asset));
      if (amount === undefined || amount === 0n) continue;
      const used = this.#spends.used(b.asset, b.window);
      const feeNote = b.asset === "ETH" && fee > 0n ? " including the network fee" : "";
      if (used + amount <= b.amount) {
        out.push(c("policy_budget", "pass", `Within your ${WINDOW_WORDS[b.window].adjective} budget: ${this.#text(used + amount, b.asset)} of ${this.#text(b.amount, b.asset, true)}${feeNote}.`));
      } else {
        out.push(c("policy_budget", "fail", this.overMessage(b, amount, what, fee)));
      }
    }
    return out;
  }

  /** Why `amount` more would go over `b`, with when room frees up. */
  overMessage(b: Budget, amount: bigint, what: "this" | "these" = "this", fee = 0n): string {
    const words = WINDOW_WORDS[b.window];
    const used = this.#spends.used(b.asset, b.window);
    const release = this.#spends.nextRelease(b.asset, b.window);
    const when = release !== null ? ` Earlier payments start to leave the budget ${inAbout(release - this.#now())}.` : "";
    const needs = what === "these" ? "these need" : "this needs";
    // The fee counts only in the ETH budget; shown on its own, so a payment of exactly the budget is explained (#471).
    const withFee = b.asset === "ETH" && fee > 0n && fee < amount;
    const need = withFee
      ? `${this.#text(amount - fee, b.asset)} plus about ${this.#text(fee, b.asset)} for the network fee (${this.#text(amount, b.asset)} in all)`
      : this.#text(amount, b.asset);
    const feeTipsIt = withFee && used + amount - fee <= b.amount ? " The network fee is what takes it over: the budget counts fees you pay." : "";
    return (
      `This would go over your ${words.adjective} budget of ${this.#text(b.amount, b.asset, true)}: ${this.#text(used, b.asset)} was already sent in ${words.span}, and ${needs} ${need}.${feeTipsIt}` +
      `${when} Ask for a smaller amount, wait, or change the budget in Settings.`
    );
  }

  /**
   * Right before sending: checks every budget against what is already sent and records these spends,
   * in one step. Returns null when it fits, or the reason it does not (then nothing is recorded).
   */
  reserve(items: readonly { readonly id: string; readonly spends: readonly Spend[] }[], what: "this" | "these" = "this"): string | null {
    const over = this.#spends.tryReserve(this.#budgets(), items);
    if (!over) return null;
    const all = items.flatMap((i) => i.spends);
    const amount = totalsByAsset(all).get(budgetAsset(over.asset)) ?? 0n;
    return this.overMessage(over, amount, what, feeOf(all));
  }

  /** Nothing was sent under `id` after all: it stops counting. */
  release(id: string): void {
    this.#spends.release(id);
  }

  /** Under `id` only the network fee was paid: only the fee still counts. */
  keepFeeOnly(id: string): void {
    this.#spends.keepFeeOnly(id);
  }

  /** Whether these spends fit, without recording them (for automatic payments decided before paying). */
  fits(spends: readonly Spend[]): boolean {
    return exceeded(this.#budgets(), spends, (b) => this.#spends.used(b.asset, b.window)) === null;
  }

  /**
   * Keeps the spending record in step with the proposal: a payment that was never sent stops
   * counting; one that reverted keeps only its network fee. A payment interrupted by a reload keeps
   * counting, since it may have been sent.
   */
  settle(record: ProposalRecord): void {
    switch (record.state) {
      case "rejected_by_user":
      case "failed":
      case "awaiting_user_approval":
      case "auto_authorised":
      case "approved":
      case "cancelled":
      case "expired":
        this.#spends.release(record.id);
        return;
      case "reverted":
        this.#spends.keepFeeOnly(record.id);
        return;
      default:
        return;
    }
  }

  /** Every budget with what is used and left now. */
  usage(): BudgetUsage[] {
    return this.#budgets().map((b) => {
      const used = this.#spends.used(b.asset, b.window);
      const release = this.#spends.nextRelease(b.asset, b.window);
      const { decimals, symbol } = this.#label(b.asset);
      return {
        asset: b.asset,
        symbol,
        window: b.window,
        limit: amountText(b.amount, decimals),
        used: shortAmountText(used, decimals),
        left: shortAmountText(b.amount > used ? b.amount - used : 0n, decimals),
        nextReleaseAt: release !== null ? new Date(release).toISOString() : null,
      };
    });
  }

  #label(asset: BudgetAsset): { decimals: number; symbol: string | null } {
    if (asset === "ETH") return { decimals: 18, symbol: "ETH" };
    const resolved = this.#tokens.resolve(asset);
    return resolved.status === "listed" ? { decimals: resolved.token.decimals, symbol: resolved.token.symbol } : { decimals: 0, symbol: null };
  }

  /** An amount for a message: short (see shortAmountText), or `exact` for a budget the user typed. */
  #text(amount: bigint, asset: BudgetAsset, exact = false): string {
    const { decimals, symbol } = this.#label(asset);
    if (!symbol) return `${amount} units of the token ${asset}`;
    return `${exact ? amountText(amount, decimals) : shortAmountText(amount, decimals)} ${symbol}`;
  }
}

/** The network fee among `spends` (ETH). */
function feeOf(spends: readonly Spend[]): bigint {
  return spends.reduce((sum, s) => (s.fee ? sum + s.amount : sum), 0n);
}

/**
 * An amount people can read: below 1, four significant digits (0.00131467900129072 -> "0.001315");
 * from 1 up, at most six decimals. Never shown as "0" when it is not zero.
 */
export function shortAmountText(amount: bigint, decimals: number): string {
  const exact = amountText(amount, decimals);
  const value = Number(exact);
  if (amount === 0n || !Number.isFinite(value)) return exact;
  const short = value < 1 ? value.toPrecision(4) : value.toFixed(6);
  // toPrecision may use exponent form for very small values; plain decimals read better.
  const plain = short.includes("e") ? value.toFixed(Math.min(20, decimals)) : short;
  const trimmed = plain.includes(".") ? plain.replace(/0+$/, "").replace(/\.$/, "") : plain;
  return trimmed.length < exact.length ? trimmed : exact;
}

function amountText(amount: bigint, decimals: number): string {
  const text = formatUnits(amount, decimals);
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

/** "in about 3 hours", "in about 2 days", "in a minute or less". */
export function inAbout(ms: number): string {
  const minutes = Math.ceil(Math.max(0, ms) / 60_000);
  if (minutes <= 1) return "in a minute or less";
  if (minutes < 60) return `in about ${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in about ${hours} hour${hours === 1 ? "" : "s"}`;
  return `in about ${Math.round(hours / 24)} days`;
}
