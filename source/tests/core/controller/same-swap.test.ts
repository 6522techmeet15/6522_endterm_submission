import { describe, expect, it } from "vitest";
import { sameRequest, sameSwap } from "../../../packages/core/controller/proposals.js";
import type { ProposalRecord } from "../../../packages/core/controller/proposal-store.js";

type Intent = ProposalRecord["intent"];
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

function swap(overrides: Record<string, unknown> = {}): Intent {
  return {
    schemaVersion: "1.0", kind: "uniswap_swap", chainId: 31337, tokenIn: WETH, tokenOut: USDC, fee: 500, slippageBps: 50,
    deadline: 1, mode: "exact_input", amountInRaw: "1000", quotedAmountOutRaw: "2000", minAmountOutRaw: "1990", ...overrides,
  } as unknown as Intent;
}

describe("sameSwap (#362)", () => {
  it("matches the same request even when the quote moved", () => {
    expect(sameSwap(swap(), swap({ tokenIn: WETH.toLowerCase(), quotedAmountOutRaw: "1900", minAmountOutRaw: "1890", deadline: 9 }))).toBe(true);
    expect(sameRequest(swap(), swap())).toBe(true);
  });

  it("does not match another amount, token, direction, mode or chain", () => {
    expect(sameSwap(swap(), swap({ amountInRaw: "1001" }))).toBe(false);
    expect(sameSwap(swap(), swap({ tokenIn: USDC, tokenOut: WETH }))).toBe(false);
    expect(sameSwap(swap(), swap({ chainId: 1 }))).toBe(false);
    expect(sameSwap(swap(), swap({ mode: "exact_output", amountOutRaw: "1000", amountInRaw: undefined }))).toBe(false);
  });

  it("matches exact-output swaps on the amount out", () => {
    const out = (amountOutRaw: string, maxAmountInRaw: string) => swap({ mode: "exact_output", amountInRaw: undefined, amountOutRaw, maxAmountInRaw });
    expect(sameSwap(out("5", "10"), out("5", "11"))).toBe(true);
    expect(sameSwap(out("5", "10"), out("6", "10"))).toBe(false);
  });
});
