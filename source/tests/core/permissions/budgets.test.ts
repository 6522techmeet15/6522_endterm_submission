import { describe, expect, it } from "vitest";
import { BUDGET_WINDOW_MS, MemorySpendStore, SpendLedger, budgetAsset, exceeded, sameBudget, totalsByAsset, type Budget, type SpendEntry, type SpendStore } from "../../../packages/core/permissions/budgets.js";

/** The record the spending budgets (#108) are counted against: windows, reserving, releasing. */

const TOKEN = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const ETH = 10n ** 18n;
const HOUR = 60 * 60_000;

function clock(start = 1_000_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

const dayEth = (amount: bigint): Budget => ({ asset: "ETH", window: "day", amount });

describe("budgetAsset and sameBudget", () => {
  it("keeps ETH and lower-cases token addresses", () => {
    expect(budgetAsset("eth")).toBe("ETH");
    expect(budgetAsset(TOKEN)).toBe(TOKEN.toLowerCase());
  });

  it("treats the same asset and window as one budget, whatever the case", () => {
    expect(sameBudget({ asset: TOKEN as `0x${string}`, window: "day" }, { asset: TOKEN.toLowerCase() as `0x${string}`, window: "day" })).toBe(true);
    expect(sameBudget({ asset: "ETH", window: "day" }, { asset: "ETH", window: "week" })).toBe(false);
  });

  it("adds amounts per asset", () => {
    const totals = totalsByAsset([
      { asset: "ETH", amount: 1n },
      { asset: TOKEN as `0x${string}`, amount: 5n },
      { asset: "ETH", amount: 2n, fee: true },
    ]);
    expect(totals.get("ETH")).toBe(3n);
    expect(totals.get(TOKEN.toLowerCase() as `0x${string}`)).toBe(5n);
  });
});

describe("exceeded", () => {
  it("names the first budget the spends would go over, or null", () => {
    const budgets = [dayEth(ETH), { asset: "ETH" as const, window: "week" as const, amount: 2n * ETH }];
    expect(exceeded(budgets, [{ asset: "ETH", amount: ETH / 2n }], () => ETH / 2n)).toBeNull();
    expect(exceeded(budgets, [{ asset: "ETH", amount: ETH / 2n + 1n }], () => ETH / 2n)).toEqual(budgets[0]);
  });

  it("ignores budgets for assets the payment does not use", () => {
    expect(exceeded([{ asset: TOKEN.toLowerCase() as `0x${string}`, window: "day", amount: 1n }], [{ asset: "ETH", amount: 100n * ETH }], () => 0n)).toBeNull();
  });
});

describe("SpendLedger", () => {
  it("counts what was reserved within the window and lets it go after the window", () => {
    const t = clock();
    const ledger = new SpendLedger(new MemorySpendStore(), t.now);
    expect(ledger.tryReserve([dayEth(ETH)], [{ id: "a", spends: [{ asset: "ETH", amount: (6n * ETH) / 10n }] }])).toBeNull();
    expect(ledger.used("ETH", "day")).toBe((6n * ETH) / 10n);

    // A second 0.6 ETH goes over 1 ETH a day and records nothing.
    expect(ledger.tryReserve([dayEth(ETH)], [{ id: "b", spends: [{ asset: "ETH", amount: (6n * ETH) / 10n }] }])).toEqual(dayEth(ETH));
    expect(ledger.has("b")).toBe(false);
    expect(ledger.nextRelease("ETH", "day")).toBe(t.now() + BUDGET_WINDOW_MS.day);

    t.advance(BUDGET_WINDOW_MS.day + 1);
    expect(ledger.used("ETH", "day")).toBe(0n);
    expect(ledger.nextRelease("ETH", "day")).toBeNull();
    expect(ledger.tryReserve([dayEth(ETH)], [{ id: "b", spends: [{ asset: "ETH", amount: (6n * ETH) / 10n }] }])).toBeNull();
  });

  it("checks a group as a whole: all of it is recorded, or none", () => {
    const ledger = new SpendLedger(new MemorySpendStore(), clock().now);
    const group = [
      { id: "a", spends: [{ asset: "ETH" as const, amount: (6n * ETH) / 10n }] },
      { id: "b", spends: [{ asset: "ETH" as const, amount: (6n * ETH) / 10n }] },
    ];
    expect(ledger.tryReserve([dayEth(ETH)], group)).toEqual(dayEth(ETH));
    expect(ledger.has("a") || ledger.has("b")).toBe(false);
    expect(ledger.used("ETH", "day")).toBe(0n);
  });

  it("replaces a payment reserved again instead of counting it twice", () => {
    const ledger = new SpendLedger(new MemorySpendStore(), clock().now);
    const one = [{ id: "a", spends: [{ asset: "ETH" as const, amount: (6n * ETH) / 10n }] }];
    expect(ledger.tryReserve([dayEth(ETH)], one)).toBeNull();
    expect(ledger.tryReserve([dayEth(ETH)], one)).toBeNull();
    expect(ledger.used("ETH", "day")).toBe((6n * ETH) / 10n);
  });

  it("releases a payment that was never sent, and keeps only the fee of one that reverted", () => {
    const ledger = new SpendLedger(new MemorySpendStore(), clock().now);
    ledger.tryReserve([], [{ id: "a", spends: [{ asset: "ETH", amount: ETH }, { asset: "ETH", amount: 100n, fee: true }] }]);
    ledger.tryReserve([], [{ id: "b", spends: [{ asset: "ETH", amount: ETH }, { asset: "ETH", amount: 100n, fee: true }] }]);
    ledger.release("a");
    ledger.keepFeeOnly("b");
    expect(ledger.has("a")).toBe(false);
    expect(ledger.used("ETH", "day")).toBe(100n);
  });

  it("keeps the record across page loads and drops entries older than a week", () => {
    const t = clock();
    const store = new MemorySpendStore();
    const first = new SpendLedger(store, t.now);
    first.tryReserve([], [{ id: "old", spends: [{ asset: "ETH", amount: 1n }] }]);
    t.advance(BUDGET_WINDOW_MS.week + HOUR);
    first.tryReserve([], [{ id: "new", spends: [{ asset: "ETH", amount: 2n }] }]);
    expect(store.load().map((e) => e.id)).toEqual(["new"]);

    const reloaded = new SpendLedger(store, t.now);
    expect(reloaded.used("ETH", "week")).toBe(2n);
  });

  it("ignores stored entries that are not well formed", () => {
    const store: SpendStore = {
      load: () =>
        [
          { id: "ok", asset: "ETH", amount: 5n, at: 1_000_000_000_000 },
          { id: "negative", asset: "ETH", amount: -5n, at: 1_000_000_000_000 },
          { id: "string-amount", asset: "ETH", amount: "5", at: 1_000_000_000_000 },
          { id: "bad-asset", asset: "USDC", amount: 5n, at: 1_000_000_000_000 },
          null,
        ] as unknown as SpendEntry[],
      save: () => undefined,
    };
    expect(new SpendLedger(store, clock().now).used("ETH", "day")).toBe(5n);
  });

  it("still holds the budgets for this page when storage cannot save", () => {
    const store: SpendStore = { load: () => [], save: () => { throw new Error("quota"); } };
    const ledger = new SpendLedger(store, clock().now);
    expect(ledger.tryReserve([dayEth(ETH)], [{ id: "a", spends: [{ asset: "ETH", amount: ETH }] }])).toBeNull();
    expect(ledger.tryReserve([dayEth(ETH)], [{ id: "b", spends: [{ asset: "ETH", amount: 1n }] }])).toEqual(dayEth(ETH));
  });
});
