/**
 * Whether the ticked payments of a group can be paid, in order (#410). The group card runs this on
 * every tick and the controller runs it on the same numbers before a group is approved, so both
 * always agree. Pure: no chain reads; balances and the fee come in.
 *
 * The network fee is taken first (the wallet reserves it before any call runs), then each ticked
 * payment from a running balance per asset. The first payment that cannot be paid is `short`;
 * every ticked payment after it is `blocked` until the user unticks the short one (or an earlier
 * one, which frees balance for it).
 */

/** "ETH", or a token's address in lower case. */
export type FeasibilityAsset = string;

export interface FeasibilitySpend {
  readonly asset: FeasibilityAsset;
  readonly amount: bigint;
}

export interface FeasibilityRow {
  readonly id: string;
  readonly spends: readonly FeasibilitySpend[];
}

export interface FeasibilityInput {
  readonly rows: readonly FeasibilityRow[];
  /** What the account has per asset, already less what earlier approved groups will take; null when it could not be read. */
  readonly balances: Readonly<Record<FeasibilityAsset, bigint | null>>;
  /** The group's network fee estimate in wei, paid once; null when it could not be read. */
  readonly feeWei: bigint | null;
}

export type RowStatus = "ok" | "short" | "blocked" | "left_out";

export interface Feasibility {
  readonly rows: readonly { readonly id: string; readonly status: RowStatus; readonly asset?: FeasibilityAsset }[];
  /** False when the fee itself cannot be paid (or the fee or the ETH balance is unknown). */
  readonly feeCovered: boolean;
  /** Per asset, what is left after the fee and every ticked payment that is `ok`. */
  readonly remaining: Readonly<Record<FeasibilityAsset, bigint | null>>;
  /** At least one payment is ticked and every ticked payment is `ok`. */
  readonly canSend: boolean;
}

export const ETH_ASSET: FeasibilityAsset = "ETH";

export function checkFeasibility(input: FeasibilityInput, included: ReadonlySet<string> = new Set(input.rows.map((r) => r.id))): Feasibility {
  const left: Record<FeasibilityAsset, bigint | null> = { ...input.balances };
  const eth = left[ETH_ASSET] ?? null;
  const feeCovered = eth !== null && input.feeWei !== null && input.feeWei <= eth;
  if (feeCovered) left[ETH_ASSET] = eth - input.feeWei!;
  let stopped = !feeCovered;
  const rows = input.rows.map((row) => {
    if (!included.has(row.id)) return { id: row.id, status: "left_out" as const };
    if (stopped) return { id: row.id, status: "blocked" as const };
    const short = row.spends.find((s) => {
      const have = left[s.asset];
      return have === null || have === undefined || s.amount > have;
    });
    if (short) {
      stopped = true;
      return { id: row.id, status: "short" as const, asset: short.asset };
    }
    for (const s of row.spends) left[s.asset] = left[s.asset]! - s.amount;
    return { id: row.id, status: "ok" as const };
  });
  const ticked = rows.filter((r) => r.status !== "left_out");
  return { rows, feeCovered, remaining: left, canSend: feeCovered && ticked.length > 0 && ticked.every((r) => r.status === "ok") };
}

/** The same input as plain strings, for a review the page can hold (bigints do not survive JSON). */
export interface FeasibilityView {
  readonly rows: readonly { readonly id: string; readonly spends: readonly { readonly asset: FeasibilityAsset; readonly amount: string }[] }[];
  readonly balances: Readonly<Record<FeasibilityAsset, string | null>>;
  readonly feeWei: string | null;
  /** How to show each asset: its symbol (or address) and decimals. */
  readonly assets: Readonly<Record<FeasibilityAsset, { readonly label: string; readonly decimals: number }>>;
}

export function feasibilityView(input: FeasibilityInput, assets: FeasibilityView["assets"]): FeasibilityView {
  return {
    rows: input.rows.map((r) => ({ id: r.id, spends: r.spends.map((s) => ({ asset: s.asset, amount: s.amount.toString() })) })),
    balances: Object.fromEntries(Object.entries(input.balances).map(([k, v]) => [k, v === null ? null : v.toString()])),
    feeWei: input.feeWei === null ? null : input.feeWei.toString(),
    assets,
  };
}

export function feasibilityInput(view: FeasibilityView): FeasibilityInput {
  return {
    rows: view.rows.map((r) => ({ id: r.id, spends: r.spends.map((s) => ({ asset: s.asset, amount: BigInt(s.amount) })) })),
    balances: Object.fromEntries(Object.entries(view.balances).map(([k, v]) => [k, v === null ? null : BigInt(v)])),
    feeWei: view.feeWei === null ? null : BigInt(view.feeWei),
  };
}
