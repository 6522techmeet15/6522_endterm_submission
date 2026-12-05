import { parseUnits } from "ethers";
import { budgetAsset, type Budget, type BudgetWindow, type SpendEntry, type SpendStore } from "#packages/core/permissions/index.js";
import type { KeyValueStorage } from "../../../lib/utils.js";

/**
 * The daily and weekly spending budgets the user set in Settings (#108), and the record of what the
 * app sent that they are counted against. Both are kept with the page's other saved values in
 * general.db (the chat server's /state, on this computer), one list per network. Storage is not
 * trusted: every read is checked again, and
 * anything malformed is left out. Only the Settings form writes the budgets; no agent tool can.
 */
export const BUDGETS_KEY = "ethps.budgets.v1";
export const SPENDING_KEY = "ethps.spending.v1";

/** At most this many budgets: one per asset and window is plenty. */
export const MAX_BUDGETS = 12;

export type BudgetInput = { readonly ok: true; readonly amount: bigint } | { readonly ok: false; readonly message: string };

/** Parses what the user typed ("0.5", "100") in the asset's units. More than zero, at most `decimals` decimal places. */
export function parseBudgetInput(text: string, decimals: number, symbol: string): BudgetInput {
  const value = text.trim();
  if (!/^\d+(\.\d+)?$/.test(value)) return { ok: false, message: `Enter an amount in ${symbol}, for example 2.` };
  let amount: bigint;
  try {
    amount = parseUnits(value, decimals);
  } catch {
    return { ok: false, message: `Use at most ${decimals} decimal places for ${symbol}.` };
  }
  if (amount <= 0n) return { ok: false, message: "The budget must be more than 0." };
  return { ok: true, amount };
}

function readAll(storage: KeyValueStorage | null, key: string): Record<string, unknown> {
  try {
    const raw = storage?.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function writeAll(storage: KeyValueStorage | null, key: string, networkKey: string, value: unknown): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify({ ...readAll(storage, key), [networkKey]: value }));
    return true;
  } catch {
    return false;
  }
}

const isWindow = (w: unknown): w is BudgetWindow => w === "day" || w === "week";
const isAsset = (a: unknown): a is string => typeof a === "string" && (a === "ETH" || /^0x[0-9a-fA-F]{40}$/.test(a));
const isAmount = (a: unknown): a is string => typeof a === "string" && /^[1-9]\d{0,77}$/.test(a);

/** The saved budgets for this network, each re-checked. */
export function loadBudgets(storage: KeyValueStorage | null, networkKey: string): Budget[] {
  const saved = readAll(storage, BUDGETS_KEY)[networkKey];
  if (!Array.isArray(saved)) return [];
  const out: Budget[] = [];
  for (const b of saved.slice(0, MAX_BUDGETS)) {
    if (typeof b !== "object" || b === null) continue;
    const { asset, window, amount } = b as Record<string, unknown>;
    if (isAsset(asset) && isWindow(window) && isAmount(amount)) out.push({ asset: budgetAsset(asset), window, amount: BigInt(amount) });
  }
  return out;
}

/** Saves the budgets for this network. False when storage is blocked: they then last for this page only. */
export function saveBudgets(storage: KeyValueStorage | null, networkKey: string, budgets: readonly Budget[]): boolean {
  return writeAll(
    storage,
    BUDGETS_KEY,
    networkKey,
    budgets.map((b) => ({ asset: b.asset, window: b.window, amount: b.amount.toString() })),
  );
}

/** What the app sent on this network, for the budgets. The controller drops entries older than a week. */
export function browserSpendStore(storage: KeyValueStorage | null, networkKey: string): SpendStore {
  return {
    load(): SpendEntry[] {
      const saved = readAll(storage, SPENDING_KEY)[networkKey];
      if (!Array.isArray(saved)) return [];
      return saved.flatMap((e): SpendEntry[] => {
        if (typeof e !== "object" || e === null) return [];
        const { id, asset, amount, at, fee } = e as Record<string, unknown>;
        if (typeof id !== "string" || !isAsset(asset) || typeof amount !== "string" || !/^\d{1,78}$/.test(amount) || typeof at !== "number") return [];
        return [{ id, asset: budgetAsset(asset), amount: BigInt(amount), at, ...(fee === true ? { fee: true } : {}) }];
      });
    },
    save(entries: readonly SpendEntry[]): void {
      writeAll(
        storage,
        SPENDING_KEY,
        networkKey,
        entries.map((e) => ({ id: e.id, asset: e.asset, amount: e.amount.toString(), at: e.at, ...(e.fee ? { fee: true } : {}) })),
      );
    },
  };
}
