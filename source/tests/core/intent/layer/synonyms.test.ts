/**
 * Everyday ways to ask for a payment ("shoot 0.1 ETH to Rahul", "venmo Rahul 0.1 ETH") are requests: the
 * values the user typed in them are the user's (VERBS in packages/core/intent/layer/reader.ts). Statements,
 * questions, refusals and someone else paying stay what they were. The server's proposal check lists the
 * same verbs (packages/agent/llm_guardrails/tool_calls.py `_PAY`, tests/agent/test_tool_calls.py).
 */
import { describe, expect, it } from "vitest";
import { AddressBook } from "../../../../packages/core/permissions/address-book.js";
import { createIntentLayerV12 } from "../../../../packages/core/intent/layer/index.js";
import type { GroundContext } from "../../../../packages/core/intent/layer.js";

const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

function decisions(text: string, recipient = "Rahul"): string {
  const layer = createIntentLayerV12();
  const ctx: GroundContext = { addressBook: new AddressBook([{ name: "Rahul", address: RAHUL }]), configuredChainId: 11155111, nativeSymbol: "ETH", assetLabels: ["USDC"], purpose: "propose" };
  layer.observeUserMessage("t1", text);
  const out = layer.groundTransfer({ recipient, amountEth: "0.1" }, ctx);
  return out.kind === "intent" ? out.provenance.map((p) => `${p.field}=${p.decision}`).join(",") : out.kind;
}

describe("payment requests in other words", () => {
  it.each([
    "send 0.1 ETH to Rahul", "shoot 0.1 ETH to Rahul", "hand 0.1 ETH to Rahul", "hand over 0.1 ETH to Rahul",
    "chuck Rahul 0.1 ETH", "push 0.1 ETH to Rahul", "send over 0.1 ETH to Rahul", "give Rahul 0.1 ETH", "lend Rahul 0.1 ETH",
    "repay Rahul 0.1 ETH", "return 0.1 ETH to Rahul", "pass 0.1 ETH to Rahul", "zap 0.1 ETH to Rahul", "venmo Rahul 0.1 ETH",
    "pay back Rahul 0.1 ETH", "fund Rahul's wallet with 0.1 ETH", "deposit 0.1 ETH to Rahul", "remit 0.1 ETH to Rahul",
    "dispatch 0.1 ETH to Rahul", "gift 0.1 ETH to Rahul", "contribute 0.1 ETH to Rahul", "reimburse Rahul 0.1 ETH",
    "settle up with Rahul, 0.1 ETH", "donate 0.1 ETH to Rahul",
  ])("%s: the user chose both values", (text) => {
    expect(decisions(text)).toBe("recipient=ok,amount=ok");
  });

  it("a typed address after an everyday verb is the user's", () => {
    expect(decisions(`shoot 0.1 ETH to ${RAHUL}`, RAHUL)).toBe("recipient=ok,amount=ok");
  });

  it.each([
    "Rahul will lend me 0.1 ETH", "did you send 0.1 ETH to Rahul?", "don't shoot 0.1 ETH to Rahul", "can Rahul fund 0.1 ETH?",
    "I deposited 0.1 ETH from Rahul", "what is 0.1 ETH in USD?",
  ])("%s: still not a request", (text) => {
    expect(decisions(text)).not.toBe("recipient=ok,amount=ok");
  });
});
