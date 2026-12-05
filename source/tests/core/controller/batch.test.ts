import { getAddress } from "ethers";
import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { mockErc20 } from "../../helpers/mock-erc20.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { AccessLayerError } from "../../../packages/shared/errors/errors.js";
import { createPassthroughIntentLayer } from "../../helpers/passthrough-intent-layer.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";
import { addressTopic, ERC20_TRANSFER_TOPIC } from "../../../packages/core/tokens/erc20.js";
import { AccessController, type BatchReview } from "../../../packages/core/controller/access-controller.js";
import { MemoryProposalStore } from "../../../packages/core/controller/proposal-store.js";
import { checkFeasibility, feasibilityInput } from "../../../packages/core/batch/index.js";
import { SHARED_STATE_MS } from "../../../packages/core/controller/proposal-checks/chain-reads.js";

const SENDER = getAddress("0x0000000000000000000000000000000000000a11") as `0x${string}`;
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const PRIYA = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const ASHA = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const TUSD = "0x700b6A60ce7EaaEA56F065753d8dcB9653dbAD35";
const ONE_ETH = 10n ** 18n;
const PINNED_DESIGNATOR = "0xef010063c0c19a282a1b52b07dd5a65b58948a07dae32b";

function setup(opts: { balance?: bigint; tokenBalance?: bigint; atomic?: "supported" | "ready" | null; store?: MemoryProposalStore; batchLimitMultiplier?: number } = {}) {
  const clock = { now: Date.UTC(2026, 10, 30) };
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: opts.balance ?? 2n * ONE_ETH } });
  provider.atomicStatus = opts.atomic === undefined ? "supported" : opts.atomic;
  if (provider.atomicStatus === "supported") provider.code.set(SENDER.toLowerCase(), PINNED_DESIGNATOR);
  provider.contracts.set(TUSD.toLowerCase(), mockErc20({ name: "Test USD", symbol: "TUSD", decimals: 6, balances: { [SENDER]: opts.tokenBalance ?? 500_000_000n } }));
  let id = 0;
  const store = opts.store ?? new MemoryProposalStore();
  const controller = new AccessController({
    intentLayer: createPassthroughIntentLayer(),
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: ONE_ETH, requireApproval: true, ...(opts.batchLimitMultiplier ? { batchLimitMultiplier: opts.batchLimitMultiplier } : {}) },
    addressBook: new AddressBook([
      { name: "Rahul", address: RAHUL },
      { name: "Priya", address: PRIYA },
      { name: "Asha", address: ASHA },
    ]),
    tokens: new TokenRegistry([{ symbol: "TUSD", name: "Test USD", address: TUSD, decimals: 6, maxTransfer: "1000" }]),
    newId: () => `id-${++id}`,
    sleep: async () => undefined,
    now: () => clock.now,
    store,
  });
  return { provider, controller, store, clock };
}

async function propose(controller: AccessController, args: object): Promise<string> {
  const out = await controller.proposeTransfer(args);
  if (out.status !== "awaiting_user_approval") throw new Error(`expected awaiting approval, got ${JSON.stringify(out)}`);
  return out.review.proposalId;
}

async function twoPayments(controller: AccessController, amounts: [string, string] = ["0.1", "0.2"]): Promise<string[]> {
  return [await propose(controller, { recipient: "Rahul", amountEth: amounts[0] }), await propose(controller, { recipient: "Priya", amountEth: amounts[1] })];
}

async function rejects(p: Promise<unknown>, code: string): Promise<AccessLayerError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AccessLayerError);
  expect((err as AccessLayerError).code).toBe(code);
  return err as AccessLayerError;
}

async function sendBatch(controller: AccessController, ids: string[]): Promise<BatchReview> {
  const batch = await controller.createBatch(ids);
  await controller.approveBatch(batch.batchId, batch.digest);
  return controller.executeBatch(batch.batchId, { timeoutMs: 0 });
}

describe("batches: one wallet confirmation for several payments", () => {
  it("a payment the assistant withdraws at the user's request ends its group; the other stays on its own card", async () => {
    const { controller } = setup();
    const [first, second] = await twoPayments(controller);
    const batch = await controller.createBatch([first!, second!]);
    const withdrawn = controller.withdrawAtUserRequest(first!);
    expect(withdrawn).toMatchObject({ state: "cancelled", error: { code: "WITHDRAWN_AT_REQUEST", message: "Withdrawn by the assistant at your request. Nothing was sent." } });
    expect(controller.listBatches().find((b) => b.batchId === batch.batchId)?.state).toBe("dissolved");
    expect(controller.getReview(second!).state).toBe("awaiting_user_approval");
  });

  it("a sent payment cannot be withdrawn at the user's request", async () => {
    const { controller } = setup();
    const [first, second] = await twoPayments(controller);
    await sendBatch(controller, [first!, second!]);
    expect(() => controller.withdrawAtUserRequest(first!)).toThrow(expect.objectContaining({ code: "INVALID_STATE" }));
    expect(controller.getReview(first!).state).not.toBe("cancelled");
  });

  it("sends two ETH payments as one atomic wallet_sendCalls and confirms both", async () => {
    const { controller, provider } = setup();
    const ids = await twoPayments(controller);
    const batch = await controller.createBatch(ids);
    expect(batch.canProceed).toBe(true);
    expect(batch.upgradeRequired).toBe(false);
    expect(batch.totals).toEqual([{ asset: "ETH", amount: "0.3" }]);
    expect(batch.checks.every((c) => c.status === "pass")).toBe(true);

    await controller.approveBatch(batch.batchId, batch.digest);
    const done = await controller.executeBatch(batch.batchId, { timeoutMs: 0 });
    expect(done.state).toBe("confirmed");
    expect(done.error).toBeUndefined();
    expect(done.warnings).toEqual([]);
    expect(done.members.map((m) => m.state)).toEqual(["confirmed", "confirmed"]);
    expect(new Set(done.members.map((m) => m.txHash)).size).toBe(1);

    expect(provider.sentBatches).toHaveLength(1);
    expect(provider.sent).toHaveLength(0); // no single transactions
    const req = provider.sentBatches[0] as { atomicRequired: boolean; calls: Record<string, string>[]; version: string };
    expect(req.atomicRequired).toBe(true);
    expect(req.version).toBe("2.0.0");
    // MetaMask refuses data "0x": a plain ETH payment leaves data out, and hex is lower case.
    expect(req.calls).toEqual([
      { to: RAHUL.toLowerCase(), value: "0x16345785d8a0000" },
      { to: PRIYA.toLowerCase(), value: "0x2c68af0bb140000" },
    ]);
  });

  it("allows MetaMask's upgrade to its own pinned smart account in the same transaction", async () => {
    const { controller } = setup({ atomic: "ready" });
    const batch = await controller.createBatch(await twoPayments(controller));
    expect(batch.upgradeRequired).toBe(true);
    await controller.approveBatch(batch.batchId, batch.digest);
    const done = await controller.executeBatch(batch.batchId, { timeoutMs: 0 });
    expect(done.state).toBe("confirmed");
    expect(done.error).toBeUndefined();
    expect(await controller.batchSupport()).toBe("supported");
  });

  it("sends token payments together and checks each token Transfer event", async () => {
    const { controller, provider } = setup();
    const ids = [await propose(controller, { recipient: "Rahul", token: "TUSD", amount: "12.5" }), await propose(controller, { recipient: "Priya", token: "TUSD", amount: "2" })];
    const batch = await controller.createBatch(ids);
    expect(batch.totals).toEqual([{ asset: "TUSD", amount: "14.5" }]);
    // The mock's first batch transaction hash; only events from that very transaction count.
    const batchTx = `0x${"1".padStart(62, "0")}bb`;
    for (const [to, amount] of [[RAHUL, 12_500_000n], [PRIYA, 2_000_000n]] as const) {
      provider.logs.push({
        address: TUSD,
        topics: [ERC20_TRANSFER_TOPIC, addressTopic(SENDER), addressTopic(getAddress(to) as `0x${string}`)],
        data: `0x${amount.toString(16).padStart(64, "0")}`,
        blockNumber: 2n,
        transactionHash: batchTx,
      });
    }
    await controller.approveBatch(batch.batchId, batch.digest);
    const done = await controller.executeBatch(batch.batchId, { timeoutMs: 0 });
    expect(done.state).toBe("confirmed");
    expect(done.members.map((m) => m.token?.transferEvent)).toEqual(["verified", "verified"]);
  });
});

describe("batches: what the wallet sent is checked against what was approved", () => {
  for (const [behaviour, words] of [
    ["tamper", "amount of payment 1"],
    ["extra_call", "number of payments (3 instead of 2)"],
    ["foreign_delegate", "the smart account contract it upgrades to"],
  ] as const) {
    it(`flags a wallet that sends something else (${behaviour})`, async () => {
      const { controller, provider } = setup();
      provider.batchBehaviour = behaviour;
      const done = await sendBatch(controller, await twoPayments(controller));
      expect(done.error?.code).toBe("BATCH_MISMATCH");
      expect(done.error?.message).toContain(words);
      expect(done.members.every((m) => m.warnings.some((w) => w.includes(words)))).toBe(true);
    });
  }
});

describe("batches: nothing is sent unless every payment and the group pass", () => {
  it("refuses a group whose payments together need more ETH than the account has", async () => {
    const { controller, provider } = setup({ balance: ONE_ETH });
    const batch = await controller.createBatch(await twoPayments(controller, ["0.6", "0.6"]));
    expect(batch.checks.find((c) => c.id === "batch_eth_total")?.status).toBe("fail");
    expect(batch.canProceed).toBe(false);
    await rejects(controller.approveBatch(batch.batchId, batch.digest), "BATCH_INVALID");
    expect(provider.sentBatches).toHaveLength(0);
  });

  it("refuses a group over the limit for one group, and two identical payments", async () => {
    const { controller } = setup({ balance: 10n * ONE_ETH });
    const ids = [
      await propose(controller, { recipient: "Rahul", amountEth: "0.9" }),
      await propose(controller, { recipient: "Priya", amountEth: "0.9" }),
      await propose(controller, { recipient: "Asha", amountEth: "0.9" }),
      await propose(controller, { recipient: "Asha", amountEth: "0.9" }),
    ];
    const batch = await controller.createBatch(ids);
    expect(batch.checks.find((c) => c.id === "batch_limit")?.status).toBe("fail");
    expect(batch.checks.find((c) => c.id === "batch_duplicates")?.status).toBe("fail");
  });

  it("uses the policy's group multiplier when one is set, and 3 when it is missing or not a whole number of at least 1", async () => {
    const group = async (batchLimitMultiplier?: number) => {
      const { controller } = setup({ balance: 10n * ONE_ETH, ...(batchLimitMultiplier !== undefined ? { batchLimitMultiplier } : {}) });
      const ids = [await propose(controller, { recipient: "Rahul", amountEth: "0.9" }), await propose(controller, { recipient: "Priya", amountEth: "0.2" })];
      return (await controller.createBatch(ids)).checks.find((c) => c.id === "batch_limit");
    };
    expect(await group(1)).toMatchObject({ status: "fail", message: expect.stringContaining("1.1 ETH is over the limit of 1.0 ETH for one group") });
    expect(await group(2)).toMatchObject({ status: "pass", message: expect.stringContaining("2 times the limit") });
    expect(await group()).toMatchObject({ status: "pass", message: expect.stringContaining("3 times the limit") });
    expect(await group(0.5)).toMatchObject({ status: "pass", message: expect.stringContaining("3 times the limit") });
  });

  // Found by mutation testing (#106): the token side of the group checks had no test.
  it("refuses a group of token payments over the limit for one group (3 times one payment's)", async () => {
    const { controller } = setup({ tokenBalance: 10_000_000_000n }); // 10,000 TUSD: the balance is not the problem
    const ids = [];
    for (const [recipient, amount] of [["Rahul", "900"], ["Priya", "900"], ["Asha", "900"], ["Asha", "850"]]) {
      ids.push(await propose(controller, { recipient, token: "TUSD", amount }));
    }
    const batch = await controller.createBatch(ids);
    expect(batch.checks.find((c) => c.id === "batch_token_total")?.status).toBe("pass");
    expect(batch.checks.find((c) => c.id === "batch_limit")).toMatchObject({ status: "fail", message: expect.stringContaining("3550.0 TUSD is over the limit of 3000.0 TUSD") });
    await rejects(controller.approveBatch(batch.batchId, batch.digest), "BATCH_INVALID");
  });

  it("refuses token payments that together need more than the token balance", async () => {
    const { controller, provider } = setup(); // 500 TUSD
    const ids = [await propose(controller, { recipient: "Rahul", token: "TUSD", amount: "300" }), await propose(controller, { recipient: "Priya", token: "TUSD", amount: "300" })];
    const batch = await controller.createBatch(ids);
    expect(batch.checks.find((c) => c.id === "batch_token_total")).toMatchObject({ status: "fail", message: expect.stringContaining("600.0 TUSD, but your account has 500.0 TUSD") });
    expect(batch.checks.find((c) => c.id === "batch_limit")?.status).toBe("pass");
    await rejects(controller.approveBatch(batch.batchId, batch.digest), "BATCH_INVALID");
    expect(provider.sentBatches).toHaveLength(0);
  });

  it("refuses token payments together when the token balance cannot be read", async () => {
    const { controller, provider } = setup();
    const ids = [await propose(controller, { recipient: "Rahul", token: "TUSD", amount: "1" }), await propose(controller, { recipient: "Priya", token: "TUSD", amount: "2" })];
    provider.contracts.delete(TUSD.toLowerCase());
    const batch = await controller.createBatch(ids);
    expect(batch.checks.find((c) => c.id === "batch_token_total")).toMatchObject({ status: "fail", message: expect.stringContaining("Could not read") });
    expect(batch.canProceed).toBe(false);
  });

  it("refuses an approval of a card the user did not see", async () => {
    const { controller } = setup();
    const ids = await twoPayments(controller);
    const batch = await controller.createBatch(ids);
    await rejects(controller.approveBatch(batch.batchId, "sha256:other"), "APPROVAL_MISMATCH");
    expect(controller.getBatch(batch.batchId).state).toBe("dissolved");
    expect(ids.map((id) => controller.getReview(id).state)).toEqual(["awaiting_user_approval", "awaiting_user_approval"]);
  });

  it("stops the whole group when a stored payment changed after approval", async () => {
    const store = new MemoryProposalStore();
    const { controller, provider } = setup({ store });
    const ids = await twoPayments(controller);
    const batch = await controller.createBatch(ids);
    await controller.approveBatch(batch.batchId, batch.digest);
    const record = store.get(ids[1]!)!;
    store.set({ ...record, transaction: { ...record.transaction, to: "0x000000000000000000000000000000000000dEaD" } });
    const err = await rejects(controller.executeBatch(batch.batchId), "BATCH_MEMBER_CHANGED");
    expect(err.message).toContain("none of them was sent");
    expect(provider.sentBatches).toHaveLength(0);
    expect(controller.getReview(ids[1]!).state).toBe("invalidated");
    expect(controller.getReview(ids[0]!).state).toBe("awaiting_user_approval");
  });

  it("stops the whole group when a payment fails its last check before sending", async () => {
    const { controller, provider } = setup();
    const ids = await twoPayments(controller, ["0.4", "0.4"]);
    const batch = await controller.createBatch(ids);
    await controller.approveBatch(batch.batchId, batch.digest);
    provider.balances.set(SENDER.toLowerCase(), ONE_ETH / 10n);
    await rejects(controller.executeBatch(batch.batchId), "BATCH_MEMBER_CHANGED");
    expect(provider.sentBatches).toHaveLength(0);
  });

  it("will not send a payment of an approved group on its own", async () => {
    const { controller, provider } = setup();
    const ids = await twoPayments(controller);
    const batch = await controller.createBatch(ids);
    await controller.approveBatch(batch.batchId, batch.digest);
    await rejects(controller.execute(ids[0]!), "INVALID_STATE");
    expect(provider.sent).toHaveLength(0);
  });

  it("will not send the same group twice", async () => {
    const { controller, provider } = setup();
    const ids = await twoPayments(controller);
    const done = await sendBatch(controller, ids);
    await rejects(controller.executeBatch(done.batchId), "DUPLICATE_EXECUTION");
    expect(provider.sentBatches).toHaveLength(1);
  });

  it("refuses groups that are too small, too large, repeated or not transfers", async () => {
    const { controller } = setup({ balance: 100n * ONE_ETH });
    const [a] = await twoPayments(controller);
    await rejects(controller.createBatch([a!]), "BATCH_INVALID");
    await rejects(controller.createBatch([a!, a!]), "BATCH_INVALID");
    const many: string[] = [];
    for (let i = 0; i < 101; i++) many.push(await propose(controller, { recipient: "Rahul", amountEth: `0.0001${String(i + 1).padStart(3, "0")}` }));
    await rejects(controller.createBatch(many), "BATCH_TOO_LARGE");
  });

  it("gives the agent no way to make, approve or send a group", () => {
    const { controller } = setup();
    const port = controller.agentPort() as unknown as Record<string, unknown>;
    for (const name of ["createBatch", "approveBatch", "executeBatch", "cancelBatch", "refreshBatch", "batchSupport"]) expect(port[name]).toBeUndefined();
  });
});

describe("batches: wallets that cannot or will not batch", () => {
  it("offers no group when MetaMask has no atomic batching", async () => {
    const { controller } = setup({ atomic: null });
    expect(await controller.batchSupport()).toBe("none");
    await rejects(controller.createBatch(await twoPayments(controller)), "BATCH_NOT_SUPPORTED");
  });

  it("offers no group for an account delegated to a contract other than MetaMask's", async () => {
    const { controller, provider } = setup();
    provider.code.set(SENDER.toLowerCase(), "0xef0100000000000000000000000000000000000000beef");
    expect(await controller.batchSupport()).toBe("none");
  });

  it("puts every payment back on its card when the upgrade is declined", async () => {
    const { controller, provider } = setup({ atomic: "ready" });
    provider.sendCallsErrorCode = 5750;
    const ids = await twoPayments(controller);
    const done = await sendBatch(controller, ids);
    expect(done.state).toBe("dissolved");
    expect(done.error?.code).toBe("BATCH_UPGRADE_REJECTED");
    expect(done.error?.message).toContain("nothing was sent");
    expect(ids.map((id) => controller.getReview(id).state)).toEqual(["awaiting_user_approval", "awaiting_user_approval"]);
    // Each can still be sent on its own.
    const one = controller.getReview(ids[0]!);
    await controller.approve(one.proposalId, one.digest);
    expect((await controller.execute(one.proposalId)).state).toBe("submitted");
  });

  it("marks every payment rejected when the user rejects the group in MetaMask", async () => {
    const { controller, provider } = setup();
    provider.batchBehaviour = "reject";
    const done = await sendBatch(controller, await twoPayments(controller));
    expect(done.state).toBe("rejected_by_user");
    expect(done.members.map((m) => m.state)).toEqual(["rejected_by_user", "rejected_by_user"]);
  });

  it("reports a group MetaMask did not send", async () => {
    const { controller, provider } = setup();
    provider.batchBehaviour = "not_sent";
    const done = await sendBatch(controller, await twoPayments(controller));
    expect(done.state).toBe("failed");
    expect(done.error?.message).toContain("none of them was sent");
  });

  it("says so when MetaMask has not answered yet, and keeps the payments with MetaMask", async () => {
    const { controller, provider } = setup();
    provider.batchBehaviour = "pending";
    const done = await sendBatch(controller, await twoPayments(controller));
    expect(done.state).toBe("wallet_requested");
    expect(done.error?.code).toBe("BATCH_STATUS_UNKNOWN");
    expect(done.members.map((m) => m.state)).toEqual(["wallet_requested", "wallet_requested"]);
  });

  it("says it could not reach the wallet when no status request got through, not that MetaMask has not answered (#351)", async () => {
    const { controller, provider } = setup();
    const request = provider.request.bind(provider);
    provider.request = async (a) => {
      if (a.method === "wallet_getCallsStatus") throw new Error("wallet disconnected");
      return request(a);
    };
    const done = await sendBatch(controller, await twoPayments(controller));
    expect(done.state).toBe("wallet_requested");
    expect(done.error).toMatchObject({ code: "BATCH_STATUS_UNKNOWN", message: expect.stringContaining("could not reach your wallet") });
  });

  it("a cancelled group puts its payments back on their cards", async () => {
    const { controller } = setup();
    const ids = await twoPayments(controller);
    const batch = await controller.createBatch(ids);
    await controller.approveBatch(batch.batchId, batch.digest);
    expect(controller.cancelBatch(batch.batchId).state).toBe("dissolved");
    expect(ids.map((id) => controller.getReview(id).state)).toEqual(["awaiting_user_approval", "awaiting_user_approval"]);
  });
});

describe("batches: the assistant may suggest a group, never send one", () => {
  it("makes a group marked as the assistant's, which the user still approves and sends", async () => {
    const { controller, provider } = setup();
    const ids = await twoPayments(controller);
    const out = await controller.agentPort().proposeGroup({ proposalIds: ids });
    expect(out.status).toBe("awaiting_user_approval");
    if (out.status !== "awaiting_user_approval") return;
    expect(out.message).toContain("the agent cannot approve or send it");
    const group = controller.getBatch(out.groupId);
    expect(group.createdBy).toBe("assistant");
    expect(provider.sentBatches).toHaveLength(0);
    expect(ids.map((id) => controller.getReview(id).state)).toEqual(["awaiting_user_approval", "awaiting_user_approval"]);
  });

  it("refuses malformed suggestions, unknown ids and anything while proposals are paused", async () => {
    const { controller } = setup();
    const ids = await twoPayments(controller);
    const port = controller.agentPort();
    for (const bad of [null, {}, { proposalIds: "a,b" }, { proposalIds: [ids[0], 7] }, { proposalIds: ids, approve: true }]) {
      expect(await port.proposeGroup(bad)).toMatchObject({ status: "invalid", error: { code: "INVALID_ARGUMENTS" } });
    }
    expect(await port.proposeGroup({ proposalIds: [ids[0], "nope"] })).toMatchObject({ status: "invalid", error: { code: "PROPOSAL_NOT_FOUND" } });
    expect(await port.proposeGroup({ proposalIds: [ids[0], ids[0]] })).toMatchObject({ status: "invalid", error: { code: "BATCH_INVALID" } });
  });

  it("cannot group a payment that is no longer waiting for the user", async () => {
    const { controller } = setup();
    const ids = await twoPayments(controller);
    controller.cancel(ids[1]!);
    expect(await controller.agentPort().proposeGroup({ proposalIds: ids })).toMatchObject({ status: "invalid", error: { code: "INVALID_STATE" } });
  });

  it("a chat turn blocked by a guardrail ends the groups holding its payments", async () => {
    const { controller } = setup();
    const ids = await twoPayments(controller);
    const out = await controller.agentPort().proposeGroup({ proposalIds: ids });
    if (out.status !== "awaiting_user_approval") throw new Error(JSON.stringify(out));
    controller.withdrawFromBlockedTurn(ids[1]!);
    expect(controller.getBatch(out.groupId).state).toBe("dissolved");
    await rejects(controller.approveBatch(out.groupId, controller.getBatch(out.groupId).digest), "INVALID_STATE");
  });

  it("a suggested group with a first payment to an address can be sent at once; that payment's card warns", async () => {
    const { controller } = setup();
    // A literal address that is not a contact: a first-time recipient.
    const stranger = await propose(controller, { recipient: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65", amountEth: "0.1" });
    const [rahul] = await twoPayments(controller);
    const out = await controller.agentPort().proposeGroup({ proposalIds: [rahul!, stranger] });
    if (out.status !== "awaiting_user_approval") throw new Error(JSON.stringify(out));
    expect(out.canProceed).toBe(true);
    expect(controller.getReview(stranger).firstTimeRecipient).toBe(true);
  });
});

describe("batches: the page groups one chat turn's payments", () => {
  it("is marked as the page's grouping and needs the user like any group", async () => {
    const { controller, provider } = setup();
    const ids = await twoPayments(controller);
    const group = await controller.createBatch(ids, { by: "turn" });
    expect(group.createdBy).toBe("turn");
    expect(provider.sentBatches).toHaveLength(0);
    await controller.approveBatch(group.batchId, group.digest);
    expect((await controller.executeBatch(group.batchId, { timeoutMs: 0 })).state).toBe("confirmed");
  });
});

describe("batches: a payment being sent cannot be cancelled underneath the group", () => {
  it("refuses cancel while the group is being sent or approved, so a cancel is never overwritten", async () => {
    const { controller, provider } = setup();
    const ids = await twoPayments(controller);
    const group = await controller.createBatch(ids);
    const approving = controller.approveBatch(group.batchId, group.digest);
    expect(() => controller.cancel(ids[0]!)).toThrow(expect.objectContaining({ code: "DUPLICATE_EXECUTION" }));
    await approving;
    const sending = controller.executeBatch(group.batchId, { timeoutMs: 0 });
    expect(() => controller.cancel(ids[1]!)).toThrow(expect.objectContaining({ code: "DUPLICATE_EXECUTION" }));
    expect((await sending).state).toBe("confirmed");
    expect(provider.sentBatches).toHaveLength(1);
  });

  it("a wallet switch while the group's approval waits on the wallet is not undone by the approval (#404)", async () => {
    const { controller, provider } = setup();
    const ids = await twoPayments(controller);
    const group = await controller.createBatch(ids);
    const approving = controller.approveBatch(group.batchId, group.digest);
    provider.emit("accountsChanged", ["0x0000000000000000000000000000000000000b22"]);
    await rejects(approving, "INVALID_STATE");
    expect(ids.map((id) => controller.getReview(id).state)).toEqual(["invalidated", "invalidated"]);
    expect(controller.getBatch(group.batchId).state).toBe("dissolved");
    await expect(controller.executeBatch(group.batchId, { timeoutMs: 0 })).rejects.toBeInstanceOf(AccessLayerError);
    expect(provider.sentBatches).toHaveLength(0);
  });

  it("one payment changed while the group's approval waits: none is approved, and the change stays (#404)", async () => {
    const store = new MemoryProposalStore();
    const { controller, provider } = setup({ store });
    const ids = await twoPayments(controller);
    const group = await controller.createBatch(ids);
    const approving = controller.approveBatch(group.batchId, group.digest);
    store.set({ ...store.get(ids[1]!)!, state: "expired" }); // any change made outside the approval while it waits
    await rejects(approving, "INVALID_STATE");
    expect(ids.map((id) => controller.getReview(id).state)).toEqual(["awaiting_user_approval", "expired"]);
    expect(controller.getBatch(group.batchId).state).toBe("dissolved");
    expect(provider.sentBatches).toHaveLength(0);
  });

  it("only known kinds may be grouped: a new kind stays out until added on purpose", async () => {
    const store = new MemoryProposalStore();
    const { controller } = setup({ store });
    const ids = await twoPayments(controller);
    const r = store.get(ids[1]!)!;
    store.set({ ...r, intent: { ...r.intent, kind: "erc20_revoke" } as never });
    await rejects(controller.createBatch(ids), "BATCH_INVALID");
  });
});

/** `n` ETH payments to the three contacts in turn, each a different amount so none is a duplicate. */
async function manyPayments(controller: AccessController, n: number, each = (i: number) => `0.00${String(i + 1).padStart(2, "0")}`): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(await propose(controller, { recipient: ["Rahul", "Priya", "Asha"][i % 3]!, amountEth: each(i) }));
  return ids;
}

const openPage = (controller: AccessController) => controller.listBatches().find((b) => b.state === "awaiting_user_approval");

describe("batches: requests of more than one wallet confirmation (#410)", () => {
  it("shows 23 payments as 3 pages, the next only after the one before is confirmed, and sends every one", async () => {
    const { controller, provider } = setup();
    const ids = await manyPayments(controller, 23);
    const first = await controller.createBatch(ids);
    expect(first.members).toHaveLength(8);
    expect(first.request).toMatchObject({ page: 1, pages: 3, total: 23, state: "open" });
    expect(first.request?.queuedIds).toEqual(ids.slice(8));
    let page: BatchReview | undefined = first;
    const sizes: number[] = [];
    while (page) {
      sizes.push(page.members.length);
      await controller.approveBatch(page.batchId, page.digest);
      const done = await controller.executeBatch(page.batchId, { timeoutMs: 0 });
      expect(done.state).toBe("confirmed");
      page = openPage(controller);
    }
    expect(sizes).toEqual([8, 8, 7]);
    expect(provider.sentBatches).toHaveLength(3);
    expect(ids.map((id) => controller.getReview(id).state)).toEqual(ids.map(() => "confirmed"));
    expect(controller.listBatches().at(-1)?.request).toMatchObject({ page: 3, pages: 3, state: "done", queuedIds: [] });
  });

  it("sends only the ticked payments and records the others as rejected", async () => {
    const { controller, provider } = setup();
    const [a, b, c] = await manyPayments(controller, 3);
    const batch = await controller.createBatch([a!, b!, c!]);
    await controller.approveBatch(batch.batchId, batch.digest, {}, [a!, c!]);
    const done = await controller.executeBatch(batch.batchId, { timeoutMs: 0 });
    expect(done.state).toBe("confirmed");
    expect(done.memberIds).toEqual([a, c]);
    expect((provider.sentBatches[0] as { calls: unknown[] }).calls).toHaveLength(2);
    expect(controller.getReview(b!)).toMatchObject({ state: "cancelled" });
    expect(controller.getReview(b!).history.at(-1)?.reason).toContain("You left this payment out");
  });

  it("the card's check and the controller's agree: a short payment blocks the rest until it is unticked", async () => {
    const { controller, provider } = setup({ balance: ONE_ETH });
    const ids = await manyPayments(controller, 3, () => "0.4");
    // Three identical amounts to three people: not duplicates (different recipients).
    const batch = await controller.createBatch(ids);
    const card = (ticked: string[]) => checkFeasibility(feasibilityInput(batch.feasibility!), new Set(ticked)).rows.map((r) => r.status);
    expect(card(ids)).toEqual(["ok", "ok", "short"]);
    expect(batch.checks.find((c) => c.id === "batch_eth_total")).toMatchObject({ status: "fail", message: expect.stringContaining("Payment 3 (0.4 ETH) is the first that cannot be paid") });
    await rejects(controller.approveBatch(batch.batchId, batch.digest), "BATCH_INVALID");
    // Unticking payment 2 frees its balance for payment 3: the card says so, and the controller agrees.
    expect(card([ids[0]!, ids[2]!])).toEqual(["ok", "left_out", "ok"]);
    await controller.approveBatch(batch.batchId, batch.digest, {}, [ids[0]!, ids[2]!]);
    expect((await controller.executeBatch(batch.batchId, { timeoutMs: 0 })).state).toBe("confirmed");
    expect(provider.sentBatches).toHaveLength(1);
  });

  it("refuses ticked payments the balance cannot cover, and changes nothing", async () => {
    const { controller } = setup({ balance: ONE_ETH });
    const ids = await manyPayments(controller, 4, () => "0.4");
    const batch = await controller.createBatch(ids);
    await rejects(controller.approveBatch(batch.batchId, batch.digest, {}, ids.slice(1)), "BATCH_INVALID");
    expect(ids.map((id) => controller.getReview(id).state)).toEqual(ids.map(() => "awaiting_user_approval"));
    expect(controller.getBatch(batch.batchId).state).toBe("awaiting_user_approval");
    await rejects(controller.approveBatch(batch.batchId, batch.digest, {}, []), "BATCH_INVALID");
    await rejects(controller.approveBatch(batch.batchId, batch.digest, {}, ["id-unknown"]), "BATCH_INVALID");
  });

  it("a page rejected in the wallet stops the pages after it; the page already sent stays sent", async () => {
    const { controller, provider } = setup();
    const ids = await manyPayments(controller, 23);
    const first = await controller.createBatch(ids);
    await controller.approveBatch(first.batchId, first.digest);
    await controller.executeBatch(first.batchId, { timeoutMs: 0 });
    const second = openPage(controller)!;
    provider.batchBehaviour = "reject";
    await controller.approveBatch(second.batchId, second.digest);
    expect((await controller.executeBatch(second.batchId, { timeoutMs: 0 })).state).toBe("rejected_by_user");
    expect(openPage(controller)).toBeUndefined();
    expect(ids.slice(0, 8).map((id) => controller.getReview(id).state)).toEqual(Array(8).fill("confirmed"));
    expect(ids.slice(16).map((id) => controller.getReview(id).state)).toEqual(Array(7).fill("cancelled"));
    expect(controller.getBatch(second.batchId).request?.state).toBe("stopped");
    expect(provider.sentBatches).toHaveLength(2); // page 2 reached the wallet and was rejected there; page 3 never did
  });

  it("Cancel remaining ends this page and the rest; the page approved before still went out", async () => {
    const { controller } = setup();
    const ids = await manyPayments(controller, 12);
    const first = await controller.createBatch(ids);
    expect(first.members).toHaveLength(6);
    await controller.approveBatch(first.batchId, first.digest);
    await controller.executeBatch(first.batchId, { timeoutMs: 0 });
    const second = openPage(controller)!;
    expect(second.request).toMatchObject({ page: 2, pages: 2 });
    expect(controller.cancelBatch(second.batchId).request?.state).toBe("stopped");
    expect(ids.slice(0, 6).map((id) => controller.getReview(id).state)).toEqual(Array(6).fill("confirmed"));
    expect(ids.slice(6).map((id) => controller.getReview(id).state)).toEqual(Array(6).fill("cancelled"));
  });

  it("an expired page cancels the whole request", async () => {
    const { controller, clock } = setup();
    const ids = await manyPayments(controller, 15);
    const first = await controller.createBatch(ids);
    clock.now += 11 * 60_000;
    controller.expireDue(); // the page does this on a timer
    expect(controller.getBatch(first.batchId)).toMatchObject({ state: "dissolved", request: { state: "stopped", queuedIds: [] } });
    for (const id of ids) expect(["expired", "cancelled"]).toContain(controller.getReview(id).state);
    await rejects(controller.approveBatch(first.batchId, first.digest), "INVALID_STATE");
  });

  it("the assistant's propose_batch_payment takes more than 10 payments and says they come in parts", async () => {
    const { controller } = setup();
    const payments = Array.from({ length: 12 }, (_, i) => ({ recipient: ["Rahul", "Priya", "Asha"][i % 3]!, amount: `0.00${String(i + 1).padStart(2, "0")}` }));
    const out = (await controller.agentPort().proposeBatchPayment({ payments })) as unknown as { status: string; proposalIds: string[]; message: string };
    expect(out.status).toBe("awaiting_user_approval");
    expect(out.proposalIds).toHaveLength(12);
    expect(out.message).toContain("grouped in 2 groups of at most 10");
    expect(openPage(controller)?.request).toMatchObject({ page: 1, pages: 2, total: 12 });
  });

  it("a batch whose checks take longer than a card's time keeps every card, each with its full time from when the batch is ready", async () => {
    // Live, invoice 2041: 45 payments took over five minutes to check, and the first cards expired meanwhile.
    const { controller, provider, clock } = setup();
    const request = provider.request.bind(provider);
    provider.request = async (args) => {
      if (args.method === "eth_estimateGas") {
        clock.now += 60_000; // a slow chain read
        controller.expireDue(); // the page's timer runs meanwhile
      }
      return request(args);
    };
    const payments = Array.from({ length: 12 }, (_, i) => ({ recipient: ["Rahul", "Priya", "Asha"][i % 3]!, amount: `0.00${String(i + 1).padStart(2, "0")}` }));
    const out = (await controller.agentPort().proposeBatchPayment({ payments })) as unknown as { status: string; proposalIds: string[] };
    expect(out.status).toBe("awaiting_user_approval");
    expect(out.proposalIds.map((id) => controller.getReview(id).state)).toEqual(Array(12).fill("awaiting_user_approval"));
    // One full time for all of them, from when the last was checked (the slow reads took 12 minutes).
    const ends = new Set(out.proposalIds.map((id) => Date.parse(controller.getReview(id).expiresAt)));
    expect(ends.size).toBe(1);
    const [end] = [...ends] as [number];
    expect(end).toBeGreaterThanOrEqual(Date.UTC(2026, 10, 30) + 12 * 60_000 + 10 * 60_000);
    expect(end).toBeLessThanOrEqual(clock.now + 10 * 60_000);
    clock.now = end + 1;
    controller.expireDue(); // and they still expire once their time is up
    expect(out.proposalIds.map((id) => controller.getReview(id).state)).toEqual(Array(12).fill("expired"));
  });

  it("a batch reads the balance and fee price once and each payment's gas once, not once per check", async () => {
    // Every read goes through the light client: 45 payments read one by one, twice, took over five minutes.
    const { controller, provider } = setup();
    const calls: string[] = [];
    const request = provider.request.bind(provider);
    provider.request = async (args) => {
      calls.push(args.method);
      return request(args);
    };
    const payments = Array.from({ length: 12 }, (_, i) => ({ recipient: ["Rahul", "Priya", "Asha"][i % 3]!, amount: `0.00${String(i + 1).padStart(2, "0")}` }));
    const out = (await controller.agentPort().proposeBatchPayment({ payments })) as unknown as { status: string; proposalIds: string[] };
    expect(out.status).toBe("awaiting_user_approval");
    const count = (method: string) => calls.filter((m) => m === method).length;
    expect(count("eth_getBalance")).toBeLessThanOrEqual(2); // once for the batch, and the group's own check
    expect(count("eth_gasPrice")).toBeLessThanOrEqual(2);
    expect(count("eth_estimateGas")).toBeLessThanOrEqual(12 + 1);
    // Outside a batch, each check reads afresh.
    calls.length = 0;
    await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.5" });
    await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.6" });
    expect(count("eth_getBalance")).toBe(2);
  });

  it("a batch reads the balance again once SHARED_STATE_MS has passed, so a payment mined meanwhile counts", async () => {
    const { controller, provider, clock } = setup();
    const calls: string[] = [];
    const request = provider.request.bind(provider);
    provider.request = async (args) => {
      calls.push(args.method);
      if (args.method === "eth_estimateGas") clock.now += SHARED_STATE_MS / 2; // slow reads: time passes during the batch
      return request(args);
    };
    const payments = Array.from({ length: 6 }, (_, i) => ({ recipient: ["Rahul", "Priya", "Asha"][i % 3]!, amount: `0.00${i + 1}` }));
    const out = (await controller.agentPort().proposeBatchPayment({ payments })) as unknown as { status: string };
    expect(out.status).toBe("awaiting_user_approval");
    const count = (method: string) => calls.filter((m) => m === method).length;
    expect(count("eth_getBalance")).toBeGreaterThan(2); // not one balance for the whole batch
    expect(count("eth_estimateGas")).toBeLessThanOrEqual(6 + 1); // but each payment's gas still once
  });

  it("listing every card reads the stored records a fixed number of times, not once per card", async () => {
    // Each card's first-payment warning read (and copied) every record: 50 cards took 2,500 copies a render.
    const store = new MemoryProposalStore();
    const { controller } = setup({ store });
    // Addresses not in the address book: only those are checked for a first payment.
    for (let i = 1; i <= 12; i++) await propose(controller, { recipient: getAddress(`0x${(0xb000 + i).toString(16).padStart(40, "0")}`), amountEth: "0.001" });
    let reads = 0;
    const values = store.values.bind(store);
    store.values = () => {
      reads++;
      return values();
    };
    const reviews = controller.listReviews();
    expect(reviews).toHaveLength(12);
    expect(reviews.every((r) => JSON.stringify(r).includes('"firstTimeRecipient"'))).toBe(true);
    expect(reads).toBeLessThanOrEqual(2);
  });

  it("11 payments make two pages of 6 and 5, never a page of one", async () => {
    const { controller } = setup();
    const review = await controller.createBatch(await manyPayments(controller, 11));
    expect(review.request).toMatchObject({ page: 1, pages: 2 });
    expect(review.members).toHaveLength(6);
  });

  it("a request the wallet cannot batch leaves every payment on its own card", async () => {
    const { controller } = setup({ atomic: null });
    const ids = await manyPayments(controller, 12);
    await rejects(controller.createBatch(ids), "BATCH_NOT_SUPPORTED");
    expect(ids.map((id) => controller.getReview(id).state)).toEqual(Array(12).fill("awaiting_user_approval"));
  });
});
