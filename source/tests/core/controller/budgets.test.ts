import { getAddress } from "ethers";
import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { mockErc20 } from "../../helpers/mock-erc20.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { createPassthroughIntentLayer } from "../../helpers/passthrough-intent-layer.js";
import { createIntentLayerV12 } from "../../../packages/core/intent/index.js";
import { shortAmountText } from "../../../packages/core/controller/budget-guard.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";
import { BUDGET_WINDOW_MS, MemorySpendStore, type Budget } from "../../../packages/core/permissions/budgets.js";
import { AccessController, type TransferReview } from "../../../packages/core/controller/access-controller.js";
import type { AuditEvent } from "../../../packages/core/audit/events.js";

/**
 * Daily and weekly spending budgets (#108) through the controller: checked when a payment is proposed,
 * checked and recorded again right before it is sent, and taken back when nothing was sent.
 */

const SENDER = getAddress("0x0000000000000000000000000000000000000a11") as `0x${string}`;
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const PRIYA = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const TUSD = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const ETH = 10n ** 18n;
const PINNED_DESIGNATOR = "0xef010063c0c19a282a1b52b07dd5a65b58948a07dae32b";
const ETH_DAY: Budget = { asset: "ETH", window: "day", amount: ETH };

function setup(opts: { budgets?: readonly Budget[]; spendStore?: MemorySpendStore; start?: number } = {}) {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n * ETH } });
  provider.atomicStatus = "supported";
  provider.code.set(SENDER.toLowerCase(), PINNED_DESIGNATOR);
  provider.contracts.set(TUSD.toLowerCase(), mockErc20({ name: "Test USD", symbol: "TUSD", decimals: 6, balances: { [SENDER]: 5_000_000_000n } }));
  let t = opts.start ?? 1_800_000_000_000;
  let id = 0;
  const audit: AuditEvent[] = [];
  const controller = new AccessController({
    // Controller mechanics only: the passthrough layer trusts proposal values (no intent checks).
    intentLayer: createPassthroughIntentLayer(),
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: ETH, requireApproval: true, budgets: opts.budgets ?? [ETH_DAY] },
    addressBook: new AddressBook([
      { name: "Rahul", address: RAHUL },
      { name: "Priya", address: PRIYA },
    ]),
    tokens: new TokenRegistry([{ symbol: "TUSD", name: "Test USD", address: TUSD, decimals: 6, maxTransfer: "1000" }]),
    audit: (e) => audit.push(e),
    newId: () => `id-${++id}`,
    now: () => t,
    sleep: async () => undefined,
    ...(opts.spendStore ? { spendStore: opts.spendStore } : {}),
  });
  return { provider, controller, audit, advance: (ms: number) => (t += ms) };
}

async function propose(controller: AccessController, args: object): Promise<TransferReview> {
  const out = await controller.proposeTransfer(args);
  if (out.status !== "awaiting_user_approval") throw new Error(`expected awaiting approval, got ${JSON.stringify(out)}`);
  return out.review;
}

async function send(controller: AccessController, review: TransferReview): Promise<TransferReview> {
  await controller.approve(review.proposalId, review.digest);
  const sent = await controller.execute(review.proposalId);
  // The mock answers with a receipt at once (unless it is told to stay pending): read it.
  return sent.state === "submitted" ? controller.trackReceipt(review.proposalId, { pollIntervalMs: 0, timeoutMs: 1_000 }) : sent;
}

const budgetCheck = (review: TransferReview) => review.checks.find((c) => c.id === "policy_budget");

describe("spending budgets: single payments", () => {
  it("passes a payment within the budget and says how much of it is used", async () => {
    const { controller } = setup();
    const review = await propose(controller, { recipient: "Rahul", amountEth: "0.4" });
    expect(budgetCheck(review)?.status).toBe("pass");
    expect(budgetCheck(review)?.message).toMatch(/Within your daily budget: 0\.4\d* ETH of 1 ETH including the network fee/);
  });

  it("refuses a proposal that would go over what was already sent today", async () => {
    const { controller } = setup();
    expect((await send(controller, await propose(controller, { recipient: "Rahul", amountEth: "0.7" }))).state).toBe("confirmed");

    const second = await controller.proposeTransfer({ recipient: "Priya", amountEth: "0.4" });
    expect(second.status).toBe("rejected_by_checks");
    if (second.status !== "rejected_by_checks") return;
    const check = budgetCheck(second.review);
    expect(check?.status).toBe("fail");
    expect(check?.message).toMatch(/over your daily budget of 1 ETH/);
    expect(check?.message).toMatch(/start to leave the budget in about 24 hours/);
  });

  it("lets only as many approved payments through as the budget holds, checked right before each is sent", async () => {
    const { controller, provider } = setup();
    // Each fits on its own when proposed: proposals waiting for the user do not count yet.
    const a = await propose(controller, { recipient: "Rahul", amountEth: "0.6" });
    const b = await propose(controller, { recipient: "Priya", amountEth: "0.6" });
    expect(budgetCheck(b)?.status).toBe("pass");
    await controller.approve(b.proposalId, b.digest);
    expect((await send(controller, a)).state).toBe("confirmed");

    await expect(controller.execute(b.proposalId)).rejects.toMatchObject({ code: "REVALIDATION_FAILED" });
    expect(controller.getReview(b.proposalId).state).toBe("invalidated");
    expect(provider.sent).toHaveLength(1);
  });

  it("frees the room again when the user rejects in the wallet", async () => {
    const { controller, provider } = setup();
    provider.walletBehaviour = "reject";
    expect((await send(controller, await propose(controller, { recipient: "Rahul", amountEth: "0.9" }))).state).toBe("rejected_by_user");
    provider.walletBehaviour = "approve";

    expect(budgetCheck(await propose(controller, { recipient: "Rahul", amountEth: "0.9" }))?.status).toBe("pass");
    expect(controller.budgetUsage()[0]?.used).toBe("0");
  });

  it("keeps only the network fee of a payment that reverted", async () => {
    const { controller, provider } = setup();
    provider.receiptStatus = "reverted";
    expect((await send(controller, await propose(controller, { recipient: "Rahul", amountEth: "0.9" }))).state).toBe("reverted");

    const used = Number(controller.budgetUsage()[0]?.used);
    expect(used).toBeGreaterThan(0);
    expect(used).toBeLessThan(0.001);
  });

  it("counts again from the start once a day has passed", async () => {
    const { controller, advance } = setup();
    await send(controller, await propose(controller, { recipient: "Rahul", amountEth: "0.9" }));
    expect((await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.5" })).status).toBe("rejected_by_checks");

    advance(BUDGET_WINDOW_MS.day + 1);
    expect(budgetCheck(await propose(controller, { recipient: "Rahul", amountEth: "0.5" }))?.status).toBe("pass");
  });

  it("keeps counting after a reload when the spending is stored", async () => {
    const spendStore = new MemorySpendStore();
    // The first page sends 0.9 ETH; a fresh controller over the same store sees it.
    const first = setup({ spendStore });
    await send(first.controller, await propose(first.controller, { recipient: "Rahul", amountEth: "0.9" }));
    const reloaded = setup({ spendStore });
    expect((await reloaded.controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.5" })).status).toBe("rejected_by_checks");
  });

  it("applies a token budget to token payments only", async () => {
    const { controller } = setup({ budgets: [{ asset: TUSD.toLowerCase() as `0x${string}`, window: "week", amount: 100_000_000n }] });
    await send(controller, await propose(controller, { recipient: "Rahul", token: "TUSD", amount: "80" }));

    const over = await controller.proposeTransfer({ recipient: "Rahul", token: "TUSD", amount: "30" });
    expect(over.status).toBe("rejected_by_checks");
    if (over.status === "rejected_by_checks") expect(budgetCheck(over.review)?.message).toMatch(/weekly budget of 100 TUSD: 80 TUSD was already sent/);
    // ETH has no budget here.
    expect(budgetCheck(await propose(controller, { recipient: "Rahul", amountEth: "0.9" }))).toBeUndefined();
  });
});

describe("spending budgets: groups", () => {
  it("refuses a group over the budget as a whole", async () => {
    const { controller } = setup();
    const ids = [(await propose(controller, { recipient: "Rahul", amountEth: "0.6" })).proposalId, (await propose(controller, { recipient: "Priya", amountEth: "0.6" })).proposalId];
    const batch = await controller.createBatch(ids);
    expect(batch.canProceed).toBe(false);
    expect(batch.checks.find((c) => c.id === "policy_budget")?.message).toMatch(/these need 1\.2 ETH plus about [\d.]+ ETH for the network fee \(1\.2\d* ETH in all\)/);
  });

  it("checks a group again right before it is sent and sends none of it when it no longer fits", async () => {
    const { controller, provider } = setup();
    const ids = [(await propose(controller, { recipient: "Rahul", amountEth: "0.3" })).proposalId, (await propose(controller, { recipient: "Priya", amountEth: "0.3" })).proposalId];
    const batch = await controller.createBatch(ids);
    expect(batch.canProceed).toBe(true);
    await controller.approveBatch(batch.batchId, batch.digest);

    // Meanwhile a single payment uses most of the budget.
    await send(controller, await propose(controller, { recipient: "Rahul", amountEth: "0.6" }));

    const err = await controller.executeBatch(batch.batchId, { timeoutMs: 0 }).then(() => null, (e: unknown) => e as { code: string; details?: string[] });
    expect(err?.code).toBe("BATCH_MEMBER_CHANGED");
    expect(err?.details?.join(" ")).toMatch(/over your daily budget/);
    expect(provider.sentBatches).toHaveLength(0);
    // Each payment is back on its own card, and none of it counts.
    expect(Number(controller.budgetUsage()[0]?.used)).toBeLessThan(0.61);
  });

  it("counts a sent group with its one network fee", async () => {
    const { controller } = setup();
    const ids = [(await propose(controller, { recipient: "Rahul", amountEth: "0.3" })).proposalId, (await propose(controller, { recipient: "Priya", amountEth: "0.3" })).proposalId];
    const batch = await controller.createBatch(ids);
    await controller.approveBatch(batch.batchId, batch.digest);
    expect((await controller.executeBatch(batch.batchId, { timeoutMs: 0 })).state).toBe("confirmed");

    const used = Number(controller.budgetUsage()[0]?.used);
    // 0.6 ETH plus a fee far below a thousandth, shown to four digits.
    expect(used).toBeGreaterThanOrEqual(0.6);
    expect(used).toBeLessThan(0.601);
  });
});

describe("spending budgets: settings and the assistant's view", () => {
  it("lets the user set, replace and remove budgets, and records whether they were raised or lowered", () => {
    const { controller, audit } = setup({ budgets: [] });
    controller.setSpendingBudgets([ETH_DAY]);
    controller.setSpendingBudgets([{ ...ETH_DAY, amount: ETH / 2n }, { ...ETH_DAY, amount: ETH / 4n }]);
    expect(controller.spendingBudgets()).toEqual([{ ...ETH_DAY, amount: ETH / 4n }]);
    controller.setSpendingBudgets([]);
    expect(controller.spendingBudgets()).toEqual([]);

    const reasons = audit.filter((e) => e.type === "policy.limit_changed").map((e) => (e as { reason?: string }).reason ?? JSON.stringify(e));
    expect(reasons.join(" ")).toMatch(/user_lowered_budget[\s\S]*user_lowered_budget[\s\S]*user_raised_budget/);
  });

  it("refuses a budget of zero, an unknown window or an asset that is not an address", () => {
    const { controller } = setup({ budgets: [] });
    expect(() => controller.setSpendingBudgets([{ ...ETH_DAY, amount: 0n }])).toThrow(/amount above zero/);
    expect(() => controller.setSpendingBudgets([{ ...ETH_DAY, window: "month" as "day" }])).toThrow(/a day or a week/);
    expect(() => controller.setSpendingBudgets([{ ...ETH_DAY, asset: "USDC" as `0x${string}` }])).toThrow(/ETH or a token's address/);
  });

  it("applies a lowered budget to payments already approved", async () => {
    const { controller } = setup();
    const review = await propose(controller, { recipient: "Rahul", amountEth: "0.6" });
    await controller.approve(review.proposalId, review.digest);
    controller.setSpendingBudgets([{ ...ETH_DAY, amount: ETH / 2n }]);
    await expect(controller.execute(review.proposalId)).rejects.toMatchObject({ code: "REVALIDATION_FAILED" });
  });

  it("shows the assistant its limits read-only, with what is used and left", async () => {
    const { controller } = setup();
    await send(controller, await propose(controller, { recipient: "Rahul", amountEth: "0.25" }));
    const info = await controller.getWalletInfo();
    expect(info.spendingLimits?.perTransactionEth).toBe("1");
    const day = info.spendingLimits?.budgets[0];
    expect(day).toMatchObject({ asset: "ETH", symbol: "ETH", window: "day", limit: "1" });
    expect(Number(day?.used)).toBeGreaterThanOrEqual(0.25);
    expect(Number(day?.left)).toBeLessThanOrEqual(0.75);
    expect(day?.nextReleaseAt).not.toBeNull();
    // The agent's port has no way to change them.
    expect(Object.keys(controller.agentPort())).not.toContain("setSpendingBudgets");
  });
});

describe("spending budgets: what the user reads", () => {
  it("shortens long amounts, keeps exact ones, and never shows a non-zero amount as 0", () => {
    expect(shortAmountText(1_314_679_001_290_720n, 18)).toBe("0.001315");
    expect(shortAmountText(231_500_000_315_000n, 18)).toBe("0.0002315");
    expect(shortAmountText(100_000_000_000_000n, 18)).toBe("0.0001");
    expect(shortAmountText(1_234_567_890_000_000_000n, 18)).toBe("1.234568");
    expect(shortAmountText(123_456_789n, 6)).toBe("123.456789");
    expect(shortAmountText(0n, 18)).toBe("0");
    expect(shortAmountText(1n, 18)).not.toBe("0");
  });

  it("shows short amounts in the refusal and in Settings, and the budget exactly as set", async () => {
    const { controller } = setup({ budgets: [{ ...ETH_DAY, amount: 123_456_789_000_000n }] }); // 0.000123456789 ETH
    const out = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.0002" });
    if (out.status !== "rejected_by_checks") throw new Error(out.status);
    const message = budgetCheck(out.review)?.message ?? "";
    expect(message).toMatch(/daily budget of 0\.000123456789 ETH/);
    expect(message).toMatch(/this needs 0\.0002 ETH plus about [\d.]+ ETH for the network fee \(0\.000\d{1,4} ETH in all\)/);
    expect(controller.budgetUsage()[0]).toMatchObject({ limit: "0.000123456789", used: "0", left: "0.0001235" });
  });

  it("a payment the budget refused can be asked for again: it is not 'already proposed'", async () => {
    const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n * ETH } });
    const intent = createIntentLayerV12();
    const controller = new AccessController({
      intentLayer: intent,
      wallet: new Eip1193Wallet(provider),
      network: NETWORKS.anvil,
      policy: { allowedChainIds: [31337], maxNativeTransferWei: ETH, requireApproval: true, budgets: [{ ...ETH_DAY, amount: ETH / 1000n }] },
      addressBook: new AddressBook([{ name: "Rahul", address: RAHUL }]),
      tokens: new TokenRegistry([]),
      sleep: async () => undefined,
    });
    intent.observeUserMessage("t1", "send 0.002 eth to Rahul");
    expect((await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.002" })).status).toBe("rejected_by_checks");
    // The user raises the budget and asks again: a card, not a question about paying twice.
    controller.setSpendingBudgets([{ ...ETH_DAY, amount: ETH / 100n }]);
    intent.observeUserMessage("t2", "send 0.002 eth to Rahul");
    const again = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.002" });
    expect(again.status).toBe("awaiting_user_approval");
    // A card that stands still blocks a second one: that is a real double payment.
    intent.observeUserMessage("t3", "send 0.002 eth to Rahul");
    const third = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.002" });
    expect(third.status).toBe("needs_clarification");
    if (third.status === "needs_clarification") expect(third.reasons.map((r) => r.code)).toContain("ALREADY_PROPOSED");
  });
});
