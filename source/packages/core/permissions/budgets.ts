import type { Address } from "../wallet/types.js";

/**
 * Spending budgets (#108): at most this much of one asset in a rolling day or week, over every way
 * the app sends (single payments, groups, automatic payments, dollar payments, swaps). Set by the
 * user in Settings only; the assistant can read them, never change them.
 */
export type BudgetWindow = "day" | "week";

export const BUDGET_WINDOW_MS: Readonly<Record<BudgetWindow, number>> = Object.freeze({ day: 24 * 60 * 60_000, week: 7 * 24 * 60 * 60_000 });

/** The longest window: spending older than this never counts and is dropped. */
export const LONGEST_BUDGET_WINDOW_MS = BUDGET_WINDOW_MS.week;

/** "ETH", or a token's contract address in lower case. */
export type BudgetAsset = "ETH" | Address;

export interface Budget {
  readonly asset: BudgetAsset;
  readonly window: BudgetWindow;
  /** In wei, or the token's smallest unit. More than zero. */
  readonly amount: bigint;
}

/** What one payment takes from the budgets. `fee`: the network fee, which counts towards the ETH budgets. */
export interface Spend {
  readonly asset: BudgetAsset;
  readonly amount: bigint;
  readonly fee?: boolean;
}

/** A spend recorded when it was handed to the wallet (or the session key), under its proposal's id. */
export interface SpendEntry extends Spend {
  readonly id: string;
  /** Unix ms. */
  readonly at: number;
}

/** Where spending is kept between page loads. Like the proposals, it is never sent to a server. */
export interface SpendStore {
  load(): SpendEntry[];
  save(entries: readonly SpendEntry[]): void;
}

export class MemorySpendStore implements SpendStore {
  #entries: SpendEntry[] = [];

  load(): SpendEntry[] {
    return [...this.#entries];
  }

  save(entries: readonly SpendEntry[]): void {
    this.#entries = [...entries];
  }
}

export const budgetAsset = (asset: string): BudgetAsset => (asset.toUpperCase() === "ETH" ? "ETH" : (asset.toLowerCase() as Address));

/** Same asset and window: the newer one replaces the older (Settings keeps one per pair). */
export function sameBudget(a: Pick<Budget, "asset" | "window">, b: Pick<Budget, "asset" | "window">): boolean {
  return a.window === b.window && budgetAsset(a.asset) === budgetAsset(b.asset);
}

/** Totals per asset, in the order the assets first appear. */
export function totalsByAsset(spends: readonly Spend[]): Map<BudgetAsset, bigint> {
  const out = new Map<BudgetAsset, bigint>();
  for (const s of spends) {
    const asset = budgetAsset(s.asset);
    out.set(asset, (out.get(asset) ?? 0n) + s.amount);
  }
  return out;
}

/**
 * What the app has sent, per asset and time: the record the budgets are counted against. Entries
 * are added only when a payment goes to the wallet, after its last checks, and taken out again when
 * nothing was sent after all (rejected in MetaMask, failed before sending, returned to its card).
 *
 * Every method is synchronous, so `tryReserve` checks and records in one step: two sends running
 * at the same time cannot both fit into the same room.
 */
export class SpendLedger {
  readonly #store: SpendStore;
  readonly #now: () => number;
  #entries: SpendEntry[];

  constructor(store: SpendStore, now: () => number) {
    this.#store = store;
    this.#now = now;
    this.#entries = store.load().filter(isEntry);
  }

  /** How much of `asset` was sent in the window that ends now, leaving out the payments in `except`. */
  used(asset: BudgetAsset, window: BudgetWindow, except: ReadonlySet<string> = new Set()): bigint {
    const since = this.#now() - BUDGET_WINDOW_MS[window];
    const key = budgetAsset(asset);
    return this.#entries.reduce((sum, e) => (e.at > since && budgetAsset(e.asset) === key && !except.has(e.id) ? sum + e.amount : sum), 0n);
  }

  /** When the oldest spending still in the window leaves it (unix ms); null when nothing counts. */
  nextRelease(asset: BudgetAsset, window: BudgetWindow): number | null {
    const since = this.#now() - BUDGET_WINDOW_MS[window];
    const key = budgetAsset(asset);
    const inWindow = this.#entries.filter((e) => e.at > since && budgetAsset(e.asset) === key && e.amount > 0n);
    return inWindow.length ? Math.min(...inWindow.map((e) => e.at)) + BUDGET_WINDOW_MS[window] : null;
  }

  /**
   * Records `spends` under `id` when every budget still has room for them all, and returns null.
   * Otherwise records nothing and returns the budget that would be exceeded. A payment already
   * recorded is replaced, not counted twice.
   */
  tryReserve(budgets: readonly Budget[], spends: readonly { readonly id: string; readonly spends: readonly Spend[] }[]): Budget | null {
    const ids = new Set(spends.map((s) => s.id));
    const all = spends.flatMap((s) => s.spends);
    const over = exceeded(budgets, all, (b) => this.used(b.asset, b.window, ids));
    if (over) return over;
    this.#entries = this.#entries.filter((e) => !ids.has(e.id));
    const at = this.#now();
    for (const { id, spends: own } of spends) {
      for (const s of own) if (s.amount > 0n) this.#entries.push({ id, asset: budgetAsset(s.asset), amount: s.amount, at, ...(s.fee ? { fee: true } : {}) });
    }
    this.#save();
    return null;
  }

  /** Nothing was sent: the payment no longer counts. */
  release(id: string): void {
    if (!this.#entries.some((e) => e.id === id)) return;
    this.#entries = this.#entries.filter((e) => e.id !== id);
    this.#save();
  }

  /** Sent but reverted: only the network fee was paid, so only the fee still counts. */
  keepFeeOnly(id: string): void {
    if (!this.#entries.some((e) => e.id === id && !e.fee)) return;
    this.#entries = this.#entries.filter((e) => e.id !== id || e.fee === true);
    this.#save();
  }

  has(id: string): boolean {
    return this.#entries.some((e) => e.id === id);
  }

  #save(): void {
    const since = this.#now() - LONGEST_BUDGET_WINDOW_MS;
    this.#entries = this.#entries.filter((e) => e.at > since);
    try {
      this.#store.save(this.#entries);
    } catch {
      // Storage blocked or full: the budgets still hold for this page; they just will not survive a reload.
    }
  }
}

/** The first budget that `spends` on top of what is already used would go over, or null. */
export function exceeded(budgets: readonly Budget[], spends: readonly Spend[], used: (budget: Budget) => bigint): Budget | null {
  const totals = totalsByAsset(spends);
  for (const b of budgets) {
    const amount = totals.get(budgetAsset(b.asset));
    if (amount !== undefined && amount > 0n && used(b) + amount > b.amount) return b;
  }
  return null;
}

function isEntry(value: unknown): value is SpendEntry {
  if (typeof value !== "object" || value === null) return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.id === "string" &&
    typeof e.asset === "string" &&
    (e.asset === "ETH" || /^0x[0-9a-f]{40}$/.test(e.asset)) &&
    typeof e.amount === "bigint" &&
    e.amount >= 0n &&
    typeof e.at === "number" &&
    Number.isFinite(e.at) &&
    (e.fee === undefined || typeof e.fee === "boolean")
  );
}
