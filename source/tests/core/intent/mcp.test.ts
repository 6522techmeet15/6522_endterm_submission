import { describe, expect, it } from "vitest";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { createMcpIntentLayer, MCP_INTENT_LAYER_VERSION } from "../../../packages/core/intent/mcp.js";

const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const STRANGER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const addressBook = new AddressBook([{ name: "Rahul", address: RAHUL }]);
const ground = (args: unknown) => createMcpIntentLayer().groundTransfer(args, { addressBook, configuredChainId: 11155111, nativeSymbol: "SepoliaETH" });

describe("MCP intent layer", () => {
  it("names the client that asked on the card (Codex)", () => {
    const out = createMcpIntentLayer("Codex").groundTransfer({ recipient: STRANGER, amountEth: "0.01" }, { addressBook, configuredChainId: 11155111, nativeSymbol: "SepoliaETH" });
    if (out.kind !== "intent") throw new Error("expected an intent");
    expect(out.provenance.map((p) => p.label)).toEqual(["An address Codex gave. It is not one of your contacts.", "The amount Codex asked for"]);
    expect(out.confirmations[0]?.prompt).toMatch(/^Codex gave this address/);
    expect(JSON.stringify(out)).not.toContain("Claude");
  });

  it("starts a sentence with a capital for a generic assistant", () => {
    const out = createMcpIntentLayer("the assistant").groundTransfer({ recipient: STRANGER, amountEth: "0.01" }, { addressBook, configuredChainId: 11155111, nativeSymbol: "SepoliaETH" });
    if (out.kind !== "intent") throw new Error("expected an intent");
    expect(out.confirmations[0]?.prompt).toMatch(/^The assistant gave this address/);
  });

  it("accepts a contact named by the assistant without a tick, and says the assistant asked", () => {
    const out = ground({ recipient: "Rahul", amountEth: "0.01" });
    expect(out).toMatchObject({ kind: "intent", recipientSource: "address_book", recipientName: "Rahul", confirmations: [] });
    if (out.kind !== "intent") throw new Error("expected an intent");
    expect(out.provenance).toEqual([
      { field: "recipient", sources: [{ kind: "assistant", contact: "Rahul" }], decision: "ok", label: "Rahul, one of your contacts" },
      { field: "amount", sources: [{ kind: "assistant" }], decision: "ok", label: "The amount Claude asked for" },
    ]);
  });

  it("treats a typed address that belongs to a contact as that contact", () => {
    const out = ground({ recipient: RAHUL.toLowerCase(), amountEth: "0.01" });
    expect(out).toMatchObject({ kind: "intent", confirmations: [] });
    if (out.kind !== "intent") throw new Error("expected an intent");
    expect(out.provenance[0]).toMatchObject({ decision: "ok", sources: [{ kind: "assistant", contact: "Rahul" }] });
  });

  it("needs the user's tick for an address that is not a contact", () => {
    const out = ground({ recipient: STRANGER, amountEth: "0.01" });
    if (out.kind !== "intent") throw new Error("expected an intent");
    expect(out.provenance[0]).toMatchObject({ field: "recipient", decision: "confirm", sources: [{ kind: "assistant" }] });
    expect(out.confirmations).toEqual([{ field: "recipient", prompt: expect.stringContaining("not one of my contacts") }]);
  });

  it("asks for a missing amount instead of guessing", () => {
    expect(ground({ recipient: "Rahul" })).toMatchObject({ kind: "clarification", missing: ["amount"], reasons: [{ field: "amount", code: "MISSING_VALUE" }] });
  });

  it("refuses a name that is not a contact (never guesses an address)", () => {
    expect(ground({ recipient: "Mallory", amountEth: "0.01" }).kind).not.toBe("intent");
  });

  it("asks trusted code for the price for a dollar amount, then pays it in ETH at that price (never the assistant's figure)", () => {
    const layer = createMcpIntentLayer();
    const ctx = { addressBook, configuredChainId: 11155111, nativeSymbol: "SepoliaETH" };
    expect(layer.groundTransfer({ recipient: "Rahul", amountUsd: "10" }, ctx)).toEqual({ kind: "needs_price", usdCents: "1000" });
    const out = layer.groundTransfer({ recipient: "Rahul", amountUsd: "10" }, { ...ctx, ethUsd: { answer: 3000_00000000n, decimals: 8 } });
    if (out.kind !== "intent") throw new Error(`expected an intent, got ${out.kind}`);
    expect(out.intent).toMatchObject({ kind: "native_transfer", amountWei: "3333333333333334" });
    expect(out.usdCents).toBe("1000");
    expect(out.provenance[1]?.label).toBe("$10.00, the dollar amount Claude asked for, paid in ETH at ETHPS's own price");
  });

  it("refuses a dollar amount with more than two decimals, and says how to get whole cents (#551)", () => {
    const layer = createMcpIntentLayer();
    const out = layer.groundTransfer({ recipient: "Rahul", amountUsd: "1.052631578947368421" }, { addressBook, configuredChainId: 11155111, nativeSymbol: "SepoliaETH" });
    expect(out).toMatchObject({ kind: "invalid", code: "INVALID_ARGUMENTS", message: expect.stringContaining('compute_amount with for: "amountUsd"') });
  });

  it("refuses a whole-balance amount: it never sees the user's own words asking for all of it", () => {
    expect(ground({ recipient: "Rahul", wholeBalance: true })).toMatchObject({ kind: "invalid", code: "INVALID_ARGUMENTS" });
  });

  it("is tagged with its own version, never a numbered one", () => {
    expect(createMcpIntentLayer().version).toBe(MCP_INTENT_LAYER_VERSION);
  });
});
