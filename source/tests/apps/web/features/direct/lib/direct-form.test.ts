import { describe, expect, it } from "vitest";
import type { SwapReviewInfo } from "../../../../../../packages/core/controller/access-controller.js";
import { readDirectForm, readSwapForm, swapSummary } from "@/features/direct/lib/direct-form";

describe("the Direct forms' values and the swap summary", () => {
  const side = (symbol: string | null, native = false) => ({ native, address: null, trusted: true, symbol, name: null, decimals: 18 });
  const exactIn = {
    mode: "exact_input", tokenIn: side(null, true), tokenOut: side("TDAI"), amountIn: "0.1", amountInRaw: "1", quotedAmountOut: "298.5", quotedAmountOutRaw: "1",
    minAmountOut: "297.0", minAmountOutRaw: "1", slippage: "0.5%", slippageBps: 50, poolFee: "0.3%", router: "0x01", recipient: "0x02", deadline: "",
  } as unknown as SwapReviewInfo;
  const exactOut = {
    ...exactIn, mode: "exact_output", tokenIn: side("TDAI"), tokenOut: side(null, true), amountOut: "0.05", quotedAmountIn: "150", maxAmountIn: "150.75",
  } as unknown as SwapReviewInfo;

  it("reads exactly what was typed, and nothing that is not text", () => {
    const data = new FormData();
    data.set("recipient", " Rahul ");
    data.set("asset", "TUSD");
    data.set("amount", "12.5");
    expect(readDirectForm(data)).toEqual({ recipient: " Rahul ", asset: "TUSD", amount: "12.5" });
    const file = new FormData();
    file.set("recipient", new Blob(["0xabc"]));
    expect(readDirectForm(file)).toEqual({ recipient: "", asset: "", amount: "" });
  });

  it("reads the form; the side is pay unless it says receive", () => {
    const data = new FormData();
    data.set("pay", "ETH");
    data.set("receive", "TDAI");
    data.set("amount", "0.1");
    data.set("side", "receive");
    expect(readSwapForm(data)).toEqual({ pay: "ETH", receive: "TDAI", amount: "0.1", side: "receive" });
    data.set("side", "sideways");
    expect(readSwapForm(data).side).toBe("pay");
  });

  it("summarises both modes in plain words", () => {
    expect(swapSummary(exactIn)).toBe("Pay 0.1 ETH, receive at least 297.0 TDAI (quote 298.5).");
    expect(swapSummary(exactOut)).toBe("Receive exactly 0.05 ETH, pay at most 150.75 TDAI (quote 150).");
  });
});
