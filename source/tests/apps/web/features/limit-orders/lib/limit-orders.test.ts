import { describe, expect, it } from "vitest";
import type { LimitOrderRecord } from "../../../../../../packages/core/limit/index.js";
import { limitStore, TypedMessages } from "@/features/limit-orders/lib/limit-orders";
import { NETWORK } from "@/lib/config";
import { limitToolRefusal } from "@/features/limit-orders/lib/limit-text";
import { approx, badgeOf, isLive, outcomeKey, outcomeLine, pricesOf, requiredTicks, summaryOf } from "@/features/limit-orders/lib/limit-text";

const E18 = 10n ** 18n;
const order = (over: Partial<LimitOrderRecord> = {}): LimitOrderRecord =>
  ({
    id: "lo_1",
    kind: "limit_order",
    state: "awaiting_user_approval",
    createdAt: 0,
    expiresAt: 0,
    chainId: 31337,
    from: "0x0000000000000000000000000000000000000a11",
    digest: "d",
    steps: [],
    checks: [],
    warnings: [],
    sell: { address: "0x1", symbol: "WETH", decimals: 18, fromEth: true },
    buy: { address: "0x2", symbol: "USDC", decimals: 6, fromEth: false },
    sellAmountRaw: (E18 / 10n).toString(),
    buyAmountRaw: "250000000",
    limitPrice: "2500",
    priceUnit: "buy_per_sell",
    expiry: "week",
    validTo: 1_900_000_000,
    wrapRaw: "0",
    approveRaw: "0",
    marketBuyRaw: null,
    belowMarketBps: null,
    needsBelowMarketTick: false,
    pastedValues: [],
    calls: [],
    gasEstimates: [],
    feeEstimateWei: null,
    ...over,
  }) as unknown as LimitOrderRecord;

describe("limit-order texts", () => {
  it("say what the order sells and receives, in the user's units", () => {
    expect(summaryOf(order())).toBe(`sell 0.1 ${NETWORK.currencySymbol} for at least 250 USDC`);
    expect(pricesOf(order()).perSell).toMatch(/^2500 USDC per WETH$/);
    expect(approx("1", 18)).toBe("less than 0.000001");
    expect(approx("1234567890000000000", 18)).toBe("1.234567");
  });

  it("ask a tick for each value from outside the user's typed words, and for a below-market price", () => {
    expect(requiredTicks(order())).toEqual([]);
    const pasted = order({ pastedValues: ["amount", "price"], needsBelowMarketTick: true });
    expect(requiredTicks(pasted).map((t) => t.tick)).toEqual(["pasted_amount", "pasted_price", "below_market"]);
    expect(requiredTicks(pasted)[0]!.text).toMatch(/text I pasted/);
    // MCP mode: the values come from the outside assistant.
    expect(requiredTicks(pasted, true)[0]!.text).toMatch(/the assistant/);
  });

  it("say each outcome once, from the record", () => {
    const placed = order({ state: "done", order: { uid: "0x", status: "open" } } as Partial<LimitOrderRecord>);
    expect(isLive(placed)).toBe(true);
    expect(badgeOf(placed)).toEqual(["Open", "accent"]);
    expect(outcomeLine(placed)).toMatch(new RegExp(`^Limit order placed: sell 0.1 ${NETWORK.currencySymbol}`));
    const filled = order({ state: "done", order: { uid: "0x", status: "filled", boughtRaw: "251000000", boughtVerified: true } } as Partial<LimitOrderRecord>);
    expect(outcomeLine(filled)).toBe(`Limit order filled: sell 0.1 ${NETWORK.currencySymbol} for at least 250 USDC. You received 251 USDC, confirmed on-chain.`);
    expect(outcomeKey(filled)).not.toBe(outcomeKey(placed));
    expect(outcomeLine(order())).toBeNull();
    // A refused order says which check failed and how to fix it, not only that checks failed.
    const refused = order({ state: "failed", error: { code: "REVALIDATION_FAILED", message: "This limit order did not pass the checks.", details: ["Your limit is 99% below the current market (about 29.9 TDAI)."] } });
    expect(outcomeLine(refused)).toMatch(/did not pass the checks\. Your limit is 99% below the current market \(about 29\.9 TDAI\)\.$/);
  });
});

describe("limit-order storage", () => {
  it("keeps cards per network and survives blocked or broken storage", () => {
    const data = new Map<string, string>();
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) };
    limitStore(storage, "anvil").save([{ id: "a" }]);
    expect(limitStore(storage, "anvil").load()).toEqual([{ id: "a" }]);
    expect(limitStore(storage, "sepolia").load()).toEqual([]);
    data.set("ethps.limit-orders.anvil.v1", "{not json");
    expect(limitStore(storage, "anvil").load()).toEqual([]);
    const blocked = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => undefined };
    expect(limitStore(blocked, "anvil").load()).toEqual([]);
    expect(() => limitStore(blocked, "anvil").save([{ id: "a" }])).not.toThrow();
  });

  it("remembers the chat's messages and whether each was pasted, until a new chat", () => {
    const typed = new TypedMessages();
    typed.add("sell 0.1 ETH at 2500", false);
    typed.add("invoice text", true);
    expect(typed.list()).toEqual([{ text: "sell 0.1 ETH at 2500", pasted: false }, { text: "invoice text", pasted: true }]);
    typed.reset();
    expect(typed.list()).toEqual([]);
  });
});

describe("a limit-order tool that made nothing", () => {
  it("gives the user the controller's own reason", () => {
    const invalid = { ok: true, result: { status: "invalid", error: { code: "INVALID_ARGUMENTS", message: "The limit price must be a plain number above zero." } } };
    expect(limitToolRefusal("propose_limit_order", invalid)).toBe("The limit price must be a plain number above zero.");
    expect(limitToolRefusal("list_limit_orders", { ok: false, error: { message: "Limit orders are not set up in this app." } })).toBe("Limit orders are not set up in this app.");
    // A card, a question, failed checks (the card's own line says why) and other tools: nothing here.
    expect(limitToolRefusal("propose_limit_order", { ok: true, result: { status: "awaiting_user_approval", proposalId: "lo_1" } })).toBeNull();
    expect(limitToolRefusal("propose_limit_order", { ok: true, result: { status: "needs_clarification", questions: ["?"] } })).toBeNull();
    expect(limitToolRefusal("propose_limit_order", { ok: true, result: { status: "failed", checks: [] } })).toBeNull();
    expect(limitToolRefusal("propose_transfer", { ok: false, error: { message: "x" } })).toBeNull();
  });
});
