import { getAddress } from "ethers";
import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../../helpers/mock-eip1193.js";
import { NETWORKS } from "../../../../packages/shared/config/networks.js";
import { AccessController } from "../../../../packages/core/controller/access-controller.js";
import { AddressBook } from "../../../../packages/core/permissions/address-book.js";
import { createIntentLayerV12 } from "../../../../packages/core/intent/index.js";
import { AgentToolRegistry } from "../../../../packages/core/tools/registry.js";

const SENDER = getAddress("0x0000000000000000000000000000000000000a11");
const RAHUL = getAddress("0x90F79bf6EB2c4f870365E785982E1f101E93b906");
const PRIYA = getAddress("0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65");

function setup() {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 5n * 10n ** 17n }, gasEstimate: 21_000n, gasPrice: 1_000_000_000n });
  const intent = createIntentLayerV12();
  const addressBook = new AddressBook([
    { name: "Rahul", address: RAHUL },
    { name: "Priya", address: PRIYA },
  ]);
  let id = 0;
  let turn = 0;
  let latest = "";
  const controller = new AccessController({
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true },
    addressBook,
    intentLayer: intent,
    currentUserRequest: () => latest,
    newId: () => `p-${++id}`,
    rejectionLimit: null,
  });
  const registry = new AgentToolRegistry(controller.agentPort(), addressBook);
  const say = (text: string) => {
    latest = text;
    intent.observeUserMessage(`t${++turn}`, text);
  };
  /** The model calls compute_amount: the registry works it out, and the page reports the call to the layer. */
  const compute = async (expression: string, field?: string) => {
    const args = JSON.stringify({ expression, ...(field ? { for: field } : {}) });
    const result = await registry.dispatch("compute_amount", args);
    intent.observeToolResult(`t${turn}`, "compute_amount", result, args);
    return result;
  };
  const balances = (balance: string) =>
    intent.observeToolResult(`t${turn}`, "get_balances", { ok: true, result: { owner: SENDER, chainId: 31337, eth: { balance, balanceWei: "" }, tokens: [] } });
  const propose = (amountEth: string, recipient = "Rahul") => controller.proposeTransfer({ recipient, amountEth });
  return { intent, say, compute, balances, propose, registry };
}

type Outcome = Awaited<ReturnType<AccessController["proposeTransfer"]>>;
const created = (out: Outcome) => {
  if (out.status !== "awaiting_user_approval") throw new Error(JSON.stringify(out));
  return out.review;
};
const amountField = (out: Outcome) => created(out).provenance.find((p) => p.field === "amount");
const computed = (out: Outcome) => amountField(out)?.sources.find((s) => s.kind === "computed");

describe("intent-v12: amounts worked out with compute_amount", () => {
  it("the tool returns only the amount, never the formula with the user's values", async () => {
    const s = setup();
    s.say("send a quarter of 0.02 eth to rahul");
    const r = await s.compute("0.02 / 4");
    expect(r).toEqual({ ok: true, result: { amount: "0.005", exact: true, next: expect.any(String) } });
    const bad = await s.compute("half of 0.02");
    expect(bad.ok).toBe(false);
  });

  it("gives a dollar amount in whole cents when the call says it is for amountUsd (#551), and refuses any other field name", async () => {
    const s = setup();
    s.say("pay rahul 100 inr worth, 1 USD is 95 INR");
    expect(await s.compute("100 / 95", "amountUsd")).toEqual({ ok: true, result: { amount: "1.05", exact: false, next: expect.any(String) } });
    expect(await s.compute("100 / 95")).toMatchObject({ result: { amount: "1.052631578947368421" } });
    expect((await s.compute("100 / 95", "dollars")).ok).toBe(false);
  });

  it("works out a formula given as the amount itself, with its unit, and shows it on the card as compute_amount's (#554)", async () => {
    const s = setup();
    s.say("send a quarter of 0.02 eth to rahul");
    const out = await s.registry.dispatch("propose_transfer", JSON.stringify({ recipient: "Rahul", amount: "0.02 / 4 ETH" }));
    expect(out).toMatchObject({ ok: true, result: { status: "awaiting_user_approval" } });
    const review = (out as { result: { review: { provenance: { field: string; sources: { kind: string; formula?: string }[] }[] } } }).result.review;
    expect(review.provenance.find((p) => p.field === "amount")?.sources.find((x) => x.kind === "computed")).toMatchObject({ formula: "0.02 ÷ 4 = 0.005 ETH", from: "user" });
    // "10%" alone is a share of something not named: never worked out as 0.1 ETH.
    const share = await s.registry.dispatch("propose_transfer", JSON.stringify({ recipient: "Rahul", amount: "10% ETH" }));
    expect(share.ok && (share.result as { status?: string }).status).not.toBe("awaiting_user_approval");
  });

  it("accepts a quarter of the amount the user typed, a word the reader does not know, with the formula on a tick", async () => {
    const s = setup();
    s.say("send a quarter of 0.02 eth to rahul");
    await s.compute("0.02 / 4");
    const out = await s.propose("0.005");
    const review = created(out);
    expect(review.intentLayerVersion).toBe("intent-v12");
    expect(computed(out)).toMatchObject({ kind: "computed", formula: "0.02 ÷ 4 = 0.005 ETH", from: "user" });
    expect(amountField(out)?.decision).toBe("confirm");
    expect(review.provenance.find((p) => p.field === "recipient")?.decision).toBe("ok");
    expect(review.requiredConfirmations).toEqual([{ field: "amount", prompt: expect.stringContaining("0.02 ÷ 4 = 0.005 ETH") }]);
  });

  it("works for any wording: ten times, a fifth, 15%", async () => {
    for (const [text, formula, amount] of [
      ["pay rahul 0.0003 eth, ten times over in one go", "0.0003 * 10", "0.003"],
      ["send a fifth of 0.05 eth to rahul", "0.05 / 5", "0.01"],
      ["tip rahul 15% of 0.2 eth", "0.2 * 15%", "0.03"],
    ] as const) {
      const s = setup();
      s.say(text);
      await s.compute(formula);
      expect(computed(await s.propose(amount)), text).toMatchObject({ kind: "computed" });
    }
  });

  it("still refuses a worked-out amount with no compute_amount call behind it", async () => {
    const s = setup();
    s.say("send a quarter of 0.02 eth to rahul");
    expect((await s.propose("0.005")).status).toBe("needs_clarification");
  });

  it("refuses when the formula's result is not the proposed amount", async () => {
    const s = setup();
    s.say("send a quarter of 0.02 eth to rahul");
    await s.compute("0.02 / 4");
    expect((await s.propose("0.05")).status).toBe("needs_clarification");
  });

  it("refuses a formula that does not start from the request's own amount", async () => {
    const s = setup();
    s.say("send a quarter of 0.02 eth to rahul");
    await s.compute("0.5 * 2"); // 1 ETH, from numbers the user never wrote for this request
    expect((await s.propose("1")).status).toBe("needs_clarification");
  });

  it("refuses a formula worked out before the request, or in a turn that was forgotten", async () => {
    const s = setup();
    s.say("what is a quarter of 0.02 eth?");
    await s.compute("0.02 / 4");
    s.say("send 0.02 eth to rahul");
    expect((await s.propose("0.005")).status).toBe("needs_clarification");

    const t = setup();
    t.say("send a quarter of 0.02 eth to rahul");
    await t.compute("0.02 / 4");
    t.intent.forgetTurn("t1");
    t.say("send a quarter of 0.02 eth to rahul");
    expect((await t.propose("0.005")).status).toBe("needs_clarification");
  });

  it("refuses a formula for another recipient's request, or written in another asset", async () => {
    const s = setup();
    s.say("send a quarter of 0.02 eth to rahul");
    await s.compute("0.02 / 4");
    expect((await s.propose("0.005", "Priya")).status).toBe("needs_clarification");

    const t = setup();
    t.say("send a quarter of 0.02 eth to rahul");
    await t.compute("0.02 USDC / 4");
    expect((await t.propose("0.005")).status).toBe("needs_clarification");
  });

  it("backs one proposal per request", async () => {
    const s = setup();
    s.say("send a quarter of 0.02 eth to rahul");
    await s.compute("0.02 / 4");
    created(await s.propose("0.005"));
    expect((await s.propose("0.005")).status).toBe("needs_clarification");
  });

  it("starts from a balance only when the request gave no amount, and says it came from a tool", async () => {
    const s = setup();
    s.say("send a quarter of my eth to rahul");
    s.balances("0.3");
    await s.compute("0.3 / 4");
    const out = await s.propose("0.075");
    expect(computed(out)).toMatchObject({ kind: "computed", formula: "0.3 ÷ 4 = 0.075 ETH", from: "tool" });
    expect(amountField(out)?.label).toContain("a tool returned");

    const t = setup();
    t.say("send 0.02 eth to rahul");
    t.balances("0.3");
    await t.compute("0.3 / 4"); // a value the user wrote is never replaced by one worked out from a tool's
    expect((await t.propose("0.075")).status).toBe("needs_clarification");
  });

  it("a compute result is never a plain tool value, which would pass without a tick", async () => {
    const s = setup();
    s.say("send some eth to rahul");
    await s.compute("5 * 0.02"); // starts from nothing the user or a tool gave
    expect((await s.propose("0.1")).status).toBe("needs_clarification");
  });

  it("shows a min( ) formula on the card: whichever is less of a typed amount and half the balance", async () => {
    const s = setup();
    s.say("send rahul whichever is less, 0.1 eth or half my balance");
    s.balances("0.1");
    await s.compute("min(0.1, 0.1 / 2)");
    const out = await s.propose("0.05");
    expect(computed(out)).toMatchObject({ kind: "computed", formula: "min(0.1, 0.1 ÷ 2) = 0.05 ETH" });
    expect(created(out).requiredConfirmations.find((c) => c.field === "amount")?.prompt).toContain("min(0.1, 0.1 ÷ 2) = 0.05 ETH");
  });

  it("in a message the word list makes complex (half, double), shows the formula on the card", async () => {
    const s = setup();
    s.say("send half of 0.02 eth to rahul");
    await s.compute("0.02 / 2");
    const out = await s.propose("0.01");
    expect(computed(out)).toMatchObject({ kind: "computed", formula: "0.02 ÷ 2 = 0.01 ETH" });
    expect(amountField(out)?.label).toContain("0.02 ÷ 2 = 0.01 ETH");
    expect(created(out).requiredConfirmations.find((c) => c.field === "amount")?.prompt).toContain("0.02 ÷ 2 = 0.01 ETH");

    // Without a formula, the complex message is as before: the assistant's reading, ticked.
    const t = setup();
    t.say("send half of 0.02 eth to rahul");
    const plain = await t.propose("0.01");
    expect(computed(plain)).toBeUndefined();
    expect(amountField(plain)?.sources.some((x) => x.kind === "reading")).toBe(true);
  });
});
