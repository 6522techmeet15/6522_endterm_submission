import { describe, expect, it } from "vitest";
import type { Address } from "../../../packages/core/wallet/types.js";
import { isOnceOnly, ticketCaveats, ticketFits, type TicketBudget } from "../../../packages/core/automations/tickets.js";
import { TEST_FRAMEWORK } from "./permission-requests.test-helpers.js";

const RIYA = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
const SAM = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const DAY = 86_400;
const START = 1_795_000_000;
const ETH = { kind: "native", symbol: "ETH", decimals: 18 } as const;
const MILLI = 10n ** 15n;

const budget: TicketBudget = { asset: ETH, periodAmount: 20n * MILLI, periodSeconds: DAY, startTime: START, expiry: START + 30 * DAY, payees: [RIYA, SAM] };
const ticket = (o: Partial<{ payee: Address; amount: bigint; startTime: number; expiry: number }> = {}) => ({
  payee: RIYA,
  amount: 10n * MILLI,
  startTime: START + 2 * DAY,
  expiry: START + 3 * DAY,
  ...o,
});

describe("ticketCaveats", () => {
  it("names the payee, the most one payment may take, no calldata, one use and the time to pay, as the Sepolia run signed them", () => {
    const e = TEST_FRAMEWORK.enforcers;
    const t = ticket({ amount: 100_000_000_000_000n, startTime: 1_795_945_440, expiry: 1_796_031_540 });
    expect(ticketCaveats(TEST_FRAMEWORK, t)).toEqual([
      { enforcer: e.AllowedTargetsEnforcer, terms: RIYA.toLowerCase(), args: "0x" },
      { enforcer: e.ValueLteEnforcer, terms: `0x${"0".repeat(52)}5af3107a4000`, args: "0x" },
      { enforcer: e.ExactCalldataEnforcer, terms: "0x", args: "0x" },
      { enforcer: e.LimitedCallsEnforcer, terms: `0x${"0".repeat(63)}1`, args: "0x" },
      // allowed strictly after start - 1 and strictly before the end
      { enforcer: e.TimestampEnforcer, terms: `0x${(1_795_945_439).toString(16).padStart(32, "0")}${(1_796_031_540).toString(16).padStart(32, "0")}`, args: "0x" },
    ]);
  });

  it("refuses terms no ticket can have", () => {
    expect(() => ticketCaveats(TEST_FRAMEWORK, ticket({ amount: 0n }))).toThrow(RangeError);
    expect(() => ticketCaveats(TEST_FRAMEWORK, ticket({ startTime: 0 }))).toThrow(RangeError);
    expect(() => ticketCaveats(TEST_FRAMEWORK, ticket({ expiry: START + 2 * DAY }))).toThrow(RangeError);
  });

  it("a recurring ticket carries its own period rule instead of the one-use rule", () => {
    const e = TEST_FRAMEWORK.enforcers;
    const t = { ...ticket({ amount: 100_000_000_000_000n, startTime: 1_795_945_440, expiry: 1_797_155_040 }), periodSeconds: DAY };
    const word = (n: number | bigint) => BigInt(n).toString(16).padStart(64, "0");
    expect(ticketCaveats(TEST_FRAMEWORK, t)).toEqual([
      { enforcer: e.AllowedTargetsEnforcer, terms: RIYA.toLowerCase(), args: "0x" },
      { enforcer: e.ExactCalldataEnforcer, terms: "0x", args: "0x" },
      // at most the amount in each of its own periods, which start at its start
      { enforcer: e.NativeTokenPeriodTransferEnforcer, terms: `0x${word(100_000_000_000_000n)}${word(DAY)}${word(1_795_945_440)}`, args: "0x" },
      { enforcer: e.TimestampEnforcer, terms: `0x${(1_795_945_439).toString(16).padStart(32, "0")}${(1_797_155_040).toString(16).padStart(32, "0")}`, args: "0x" },
    ]);
    expect(isOnceOnly(TEST_FRAMEWORK, ticketCaveats(TEST_FRAMEWORK, t))).toBe(false);
    expect(() => ticketCaveats(TEST_FRAMEWORK, { ...ticket(), periodSeconds: 0 })).toThrow(RangeError);
    expect(() => ticketCaveats(TEST_FRAMEWORK, { ...ticket(), periodSeconds: 1.5 })).toThrow(RangeError);
  });

  it("is told apart from a repeating permission by its one-use rule", () => {
    expect(isOnceOnly(TEST_FRAMEWORK, ticketCaveats(TEST_FRAMEWORK, ticket()))).toBe(true);
    expect(isOnceOnly(TEST_FRAMEWORK, [{ enforcer: TEST_FRAMEWORK.enforcers.LimitedCallsEnforcer, terms: `0x${"0".repeat(63)}2`, args: "0x" }])).toBe(false);
    expect(isOnceOnly(TEST_FRAMEWORK, [])).toBe(false);
  });
});

describe("ticketFits", () => {
  it("fits an ETH payment to a listed payee inside the limit's dates and period amount", () => {
    expect(ticketFits(budget, [], ticket())).toEqual({ ok: true });
    expect(ticketFits(budget, [], ticket({ payee: SAM.toLowerCase() as Address, amount: 20n * MILLI }))).toEqual({ ok: true });
  });

  it("refuses what the chain would refuse or the limit does not cover", () => {
    expect(ticketFits({ ...budget, asset: { kind: "erc20", token: SAM } }, [], ticket())).toEqual({ ok: false, why: "not_eth" });
    expect(ticketFits(budget, [], ticket({ payee: "0x90F79bf6EB2c4f870365E785982E1f101E93b906" }))).toEqual({ ok: false, why: "not_a_payee" });
    expect(ticketFits(budget, [], ticket({ startTime: START - 1 }))).toEqual({ ok: false, why: "starts_before" });
    expect(ticketFits(budget, [], ticket({ expiry: START + 30 * DAY + 1 }))).toEqual({ ok: false, why: "ends_after" });
    expect(ticketFits(budget, [], ticket({ amount: 20n * MILLI + 1n }))).toEqual({ ok: false, why: "over_period_amount" });
  });

  it("counts a promised ticket in every period its time to pay touches, so no ticket depends on another not being claimed", () => {
    const first = ticket({ amount: 15n * MILLI, startTime: START + 2 * DAY, expiry: START + 4 * DAY }); // periods 2 and 3
    expect(ticketFits(budget, [first], ticket({ amount: 6n * MILLI, startTime: START + 3 * DAY + 10, expiry: START + 3 * DAY + 20 }))).toEqual({ ok: false, why: "over_promised" });
    expect(ticketFits(budget, [first], ticket({ amount: 5n * MILLI, startTime: START + 3 * DAY, expiry: START + 5 * DAY }))).toEqual({ ok: true });
    // A period it does not touch is free: its end is exclusive.
    expect(ticketFits(budget, [first], ticket({ amount: 20n * MILLI, startTime: START + 4 * DAY, expiry: START + 5 * DAY }))).toEqual({ ok: true });
  });

  describe("recurring tickets: the most each one can take in a period of the limit", () => {
    const weekly: TicketBudget = { ...budget, periodSeconds: 7 * DAY };
    const daily = (amount: bigint, startTime = START, expiry = START + 28 * DAY) => ({ payee: RIYA, amount, startTime, expiry, periodSeconds: DAY });

    it("counts every payment of its own that fits in one of the limit's periods", () => {
      expect(ticketFits(weekly, [], daily(2n * MILLI))).toEqual({ ok: true }); // 7 x 2 = 14
      expect(ticketFits(weekly, [], daily(3n * MILLI))).toEqual({ ok: false, why: "adds_up_over" }); // 7 x 3 = 21
      // Its last, shorter stretch counts only the payments in it: 6 x 3 = 18.
      expect(ticketFits(weekly, [], daily(3n * MILLI, START, START + 6 * DAY))).toEqual({ ok: true });
    });

    it("periods that do not line up with the limit's let one more payment into a period, and that is counted", () => {
      const amount = (26n * MILLI) / 10n;
      expect(ticketFits(weekly, [], daily(amount))).toEqual({ ok: true }); // 7 x 2.6 = 18.2
      // Starting an hour later, the limit's second week holds 8 of its days: 8 x 2.6 = 20.8.
      expect(ticketFits(weekly, [], daily(amount, START + 3600))).toEqual({ ok: false, why: "adds_up_over" });
      // Every 6 hours on a daily limit: 4 a day lined up, 5 when it starts an hour in.
      const sixHours = { payee: RIYA, amount: 5n * MILLI, startTime: START, expiry: START + 3 * DAY, periodSeconds: 6 * 3600 };
      expect(ticketFits(budget, [], sixHours)).toEqual({ ok: true });
      expect(ticketFits(budget, [], { ...sixHours, startTime: START + 3600 })).toEqual({ ok: false, why: "adds_up_over" });
    });

    it("a promised recurring ticket counts in every period it can pay in, and not after its end", () => {
      const promised = [daily(2n * MILLI, START, START + 14 * DAY)]; // 14 a week for two weeks
      expect(ticketFits(weekly, promised, ticket({ amount: 7n * MILLI, startTime: START + DAY, expiry: START + 2 * DAY }))).toEqual({ ok: false, why: "over_promised" });
      expect(ticketFits(weekly, promised, ticket({ amount: 6n * MILLI, startTime: START + DAY, expiry: START + 2 * DAY }))).toEqual({ ok: true });
      expect(ticketFits(weekly, promised, ticket({ amount: 20n * MILLI, startTime: START + 14 * DAY, expiry: START + 15 * DAY }))).toEqual({ ok: true });
      expect(ticketFits(weekly, promised, daily(MILLI))).toEqual({ ok: false, why: "over_promised" }); // 14 + 7
    });
  });
});
