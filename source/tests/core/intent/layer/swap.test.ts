import { describe, expect, it } from "vitest";
import { createIntentLayerV13, type GroundContext, type JudgeAnswer, type SwapToGround } from "../../../../packages/core/intent/index.js";
import { unclearAmountQuestions } from "../../../../packages/core/intent/layer/index.js";
import { AddressBook } from "../../../../packages/core/permissions/address-book.js";

const USDC = { kind: "token", address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6, label: "USDC" } as const;
const DAI = { kind: "token", address: "0x6B175474E89094C44Da98b954EedeAC495271d0F", decimals: 18, label: "DAI" } as const;
const ETH_FOR_USDC: SwapToGround = { pay: { kind: "eth" }, receive: USDC, exact: "pay", amountRaw: 10n ** 17n };
const YES: JudgeAnswer = { asked_in_message: 1, request_type: "request", still_wanted: true, values_match: true, verdict: "yes" };
const ctx: GroundContext = { addressBook: new AddressBook([]), configuredChainId: 1, assetLabels: ["USDC", "DAI"], purpose: "propose" };

function layerWith(...messages: string[]) {
  const layer = createIntentLayerV13();
  messages.forEach((m, i) => layer.observeUserMessage(`t${i}`, m));
  return layer;
}

describe("intent-v13 swaps", () => {
  it("sends a swap whose values the user typed to the judge, with no word list", () => {
    const out = layerWith("i think i should get some usdc. use 0.1 of my eth for it").groundSwap(ETH_FOR_USDC, ctx);
    expect(out.kind).toBe("needs_judge");
    if (out.kind === "needs_judge") expect(out.request.proposal).toEqual({ swap: "exactly 0.1 ETH for USDC" });
  });

  it("never refuses an asset the user left out: the obvious side and a token named in other words go to the judge", () => {
    const BUY_USDC: SwapToGround = { pay: { kind: "eth" }, receive: USDC, exact: "receive", amountRaw: 100n * 10n ** 6n };
    const SELL_USDC: SwapToGround = { pay: USDC, receive: { kind: "eth" }, exact: "pay", amountRaw: 50n * 10n ** 6n };
    const ethNote = (what: string) => `the user's messages do not name ETH; the assistant chose it as the asset to ${what}.`;
    const cases: [string, SwapToGround, string][] = [
      ["buy 100 usdc", BUY_USDC, ethNote("pay with")],
      ["swap 0.1 for usdc", ETH_FOR_USDC, ethNote("pay with")],
      ["sell 50 usdc", SELL_USDC, ethNote("receive")],
      ["swap 0.1 eth to usd coin", ETH_FOR_USDC, "the user's messages do not name USDC; the assistant chose it as the asset to receive."],
    ];
    for (const [text, swap, note] of cases) {
      const out = layerWith(text).groundSwap(swap, ctx);
      expect(out.kind, text).toBe("needs_judge");
      if (out.kind === "needs_judge" && "swap" in out.request.proposal) expect(out.request.proposal.note, text).toContain(note);
    }
  });

  it("puts a warning line, not a tick, on the card for an asset the assistant chose", () => {
    const out = layerWith("swap 0.1 eth for usdc").groundSwap({ ...ETH_FOR_USDC, receive: DAI }, { ...ctx, judge: YES });
    expect(out.kind).toBe("intent");
    if (out.kind !== "intent") return;
    expect(out.confirmations).toEqual([]);
    expect(out.provenance.find((f) => f.field === "receive")).toMatchObject({ sources: [], decision: "confirm", label: "You did not name DAI in this chat: the assistant chose it. Check it." });
    expect(out.provenance.find((f) => f.field === "pay")?.decision).toBe("ok");
  });

  it("asks with buttons when the judge finds the chosen asset is not the one the user named", () => {
    const out = layerWith("swap 0.1 eth for usdc").groundSwap({ ...ETH_FOR_USDC, receive: DAI }, { ...ctx, judge: { ...YES, values_match: false } });
    expect(out.kind).toBe("clarification");
    if (out.kind === "clarification") expect(out.reasons.map((r) => r.code)).toEqual(["NOT_ASKED"]);
  });

  it("makes a card when the judge says yes, citing the user's message", () => {
    const out = layerWith("swap 0.1 eth for usdc").groundSwap(ETH_FOR_USDC, { ...ctx, judge: YES });
    expect(out).toMatchObject({ kind: "intent", asked: "swap 0.1 eth for usdc", confirmations: [] });
  });

  it("asks the user with buttons when the judge cannot run", () => {
    const out = layerWith("swap 0.1 eth for usdc").groundSwap(ETH_FOR_USDC, { ...ctx, judge: "unavailable" });
    expect(out.kind).toBe("clarification");
    if (out.kind === "clarification") expect(out.reasons[0]?.choices?.map((c) => c.label)).toEqual(["Swap exactly 0.1 ETH for USDC", "Don't swap"]);
  });

  it("asks with a Swap button whose reply names only the amount, as a payment's Send button does", () => {
    const out = layerWith("swap 0.1 eth for usdc").groundSwap(ETH_FOR_USDC, { ...ctx, judge: "unavailable" });
    if (out.kind !== "clarification") throw new Error(out.kind);
    expect(out.reasons[0]?.choices?.map((c) => c.reply)).toEqual(["Yes, swap the 0.1 ETH.", "No, don't swap."]);
  });

  it("asks the judge about a message that is only a paste holding exactly this swap, as for a payment", () => {
    const layer = createIntentLayerV13();
    const text = "Please kindly swap 0.1 ETH for USDC";
    layer.observeUserMessage("t0", text, [{ text, origin: "pasted" }]);
    expect(layer.groundSwap(ETH_FOR_USDC, ctx).kind).toBe("needs_judge");
  });

  it("asks the judge about a paste that holds a second asset", () => {
    const layer = createIntentLayerV13();
    const text = "swap 0.1 ETH for USDC or DAI";
    layer.observeUserMessage("t0", text, [{ text, origin: "pasted" }]);
    expect(layer.groundSwap(ETH_FOR_USDC, ctx).kind).toBe("needs_judge");
  });

  it("takes a fraction the page worked out as the assistant's reading: a tick on the card, and the judge is told", () => {
    const thousandth = { ...ETH_FOR_USDC, amountRaw: 10n ** 15n };
    const out = layerWith("convert 1/1000 ETH to USDC").groundSwap(thousandth, ctx);
    if (out.kind !== "needs_judge") throw new Error(out.kind);
    expect(out.request.proposal).toMatchObject({ swap: "exactly 0.001 ETH for USDC", note: expect.stringContaining("assistant's reading") });
    const card = layerWith("convert 1/1000 ETH to USDC").groundSwap(thousandth, { ...ctx, judge: YES });
    expect(card).toMatchObject({ kind: "intent", confirmations: [{ field: "amount" }] });
  });

  it("asks about an amount written with a comma before any model runs, as for a payment, but not in a question", () => {
    const asked = (text: string) => unclearAmountQuestions(text, ctx).map((q) => q.raw);
    expect(asked("sawp 0,0011eth for usdc pls")).toEqual(["0,0011"]);
    expect(asked("swap usdc for 0,0011 eth")).toEqual(["0,0011"]);
    expect(asked("send 0,0011 eth to rahul")).toEqual(["0,0011"]);
    expect(asked("is 0,0011 eth worth more than usdc?")).toEqual([]);
    expect(asked("is 0,0011 eth a lot?")).toEqual([]);
  });

  it("counts a token named by its contract address", () => {
    const out = layerWith("swap 0.1 eth for the token 0x6B175474E89094C44Da98b954EedeAC495271d0F").groundSwap({ ...ETH_FOR_USDC, receive: DAI }, ctx);
    expect(out.kind).toBe("needs_judge");
  });
});

describe("intent-v13 swaps: a dollar amount paid in ETH", () => {
  // The page converted $50 to the ETH paid at its own price; the layer checks the dollars against the user's words.
  const FIFTY_DOLLARS: SwapToGround = { ...ETH_FOR_USDC, amountRaw: 16666666666666667n, usdCents: 5000n };

  it("takes the dollars the user typed as their own amount, and shows the judge the dollars, not the ETH", () => {
    const out = layerWith("swap $50 of eth for usdc").groundSwap(FIFTY_DOLLARS, ctx);
    if (out.kind !== "needs_judge") throw new Error(out.kind);
    expect(out.request.proposal).toEqual({ swap: "exactly $50.00 (paid in ETH) for USDC" });
    const card = layerWith("swap $50 of eth for usdc").groundSwap(FIFTY_DOLLARS, { ...ctx, judge: YES });
    expect(card).toMatchObject({ kind: "intent", confirmations: [] });
  });

  it("never reads a number with no currency, or in a token, as dollars", () => {
    for (const text of ["swap 50 of my eth for usdc", "swap 50 usdc worth of eth for usdc"]) {
      const out = layerWith(text).groundSwap(FIFTY_DOLLARS, ctx);
      if (out.kind !== "needs_judge") throw new Error(out.kind);
      expect(out.request.proposal).toMatchObject({ note: expect.stringContaining("assistant's reading") });
    }
  });

  it("refuses a number the user wrote in another currency", () => {
    const out = layerWith("swap 50 euros of eth for usdc").groundSwap(FIFTY_DOLLARS, ctx);
    expect(out.kind).toBe("clarification");
    if (out.kind === "clarification") expect(out.reasons.map((r) => [r.field, r.code])).toEqual([["amount", "NOT_CHOSEN_BY_USER"]]);
  });

  it("asks with buttons naming the dollars when the judge cannot run", () => {
    const out = layerWith("swap $50 of eth for usdc").groundSwap(FIFTY_DOLLARS, { ...ctx, judge: "unavailable" });
    if (out.kind !== "clarification") throw new Error(out.kind);
    expect(out.reasons[0]?.choices?.map((c) => [c.label, c.reply])).toEqual([
      ["Swap exactly $50.00 (paid in ETH) for USDC", "Yes, swap the $50.00 (paid in ETH)."],
      ["Don't swap", "No, don't swap."],
    ]);
  });
});

describe("intent-v13 swaps: ETH converted from the user's dollars with compute_usd_to_eth", () => {
  const CONVERTED = { amountUsd: "50.00", amountEth: "0.016666666666666667", rate: "3,000.00", priceFeed: "Local test price feed" };
  const FIFTY_DOLLARS_OF_ETH: SwapToGround = { ...ETH_FOR_USDC, amountRaw: 16666666666666667n };
  const layerConverted = (text: string) => {
    const layer = layerWith(text);
    layer.observeToolResult("t0", "compute_usd_to_eth", { ok: true, result: CONVERTED }, JSON.stringify({ amountUsd: "50" }));
    return layer;
  };

  it("takes the converted ETH as worked out from the user's dollars, and tells the judge how", () => {
    const out = layerConverted("swap $50 of eth for usdc").groundSwap(FIFTY_DOLLARS_OF_ETH, ctx);
    if (out.kind !== "needs_judge") throw new Error(out.kind);
    expect(out.request.proposal).toMatchObject({ note: expect.stringContaining("$50.00 / $3,000.00 per ETH (Local test price feed) = 0.016666666666666667 ETH") });
    const card = layerConverted("swap $50 of eth for usdc").groundSwap(FIFTY_DOLLARS_OF_ETH, { ...ctx, judge: YES });
    expect(card).toMatchObject({ kind: "intent", confirmations: [{ field: "amount" }] });
  });

  it("never for a number the user did not write as dollars", () => {
    const out = layerConverted("swap 50 of my eth for usdc").groundSwap(FIFTY_DOLLARS_OF_ETH, ctx);
    if (out.kind !== "needs_judge") throw new Error(out.kind);
    expect(out.request.proposal).toMatchObject({ note: expect.stringContaining("assistant's reading") });
  });
});
