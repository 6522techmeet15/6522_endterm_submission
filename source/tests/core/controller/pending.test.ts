import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { createPassthroughIntentLayer } from "../../helpers/passthrough-intent-layer.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { MemoryProposalStore } from "../../../packages/core/controller/proposal-store.js";
import type { AuditEvent } from "../../../packages/core/audit/events.js";

const SENDER = "0x0000000000000000000000000000000000000a11";
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

function setup(store = new MemoryProposalStore(), provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n ** 19n } })) {
  let id = 0;
  const audit: AuditEvent[] = [];
  const controller = new AccessController({
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true },
    addressBook: new AddressBook([{ name: "Rahul", address: RAHUL }]),
    // Controller mechanics only: the passthrough layer trusts proposal values (no intent checks).
    intentLayer: createPassthroughIntentLayer(),
    store,
    newId: () => `p-${++id}`,
    sleep: async () => undefined,
    audit: (e) => audit.push(e),
  });
  return { controller, provider, store, audit };
}

async function sent(controller: AccessController): Promise<string> {
  const out = await controller.proposeTransfer({ recipient: RAHUL, amountEth: "0.1" });
  if (out.status !== "awaiting_user_approval") throw new Error(out.status);
  await controller.approve(out.review.proposalId, out.review.digest);
  const review = await controller.execute(out.review.proposalId);
  expect(review.state).toBe("submitted");
  return review.proposalId;
}

describe("why a sent transfer has no receipt", () => {
  it("spots a transaction numbered ahead of the account (a wallet remembering an earlier chain)", async () => {
    const { controller, provider } = setup();
    provider.receiptStatus = "pending";
    provider.sendNonce = 6n;
    const id = await sent(controller);
    expect(await controller.diagnosePending(id)).toEqual({ kind: "nonce_gap", txNonce: "6", accountNonce: "0" });
  });

  it("calls an ordinary wait a wait, and says nothing once the transfer is no longer waiting", async () => {
    const { controller, provider } = setup();
    provider.receiptStatus = "pending";
    const id = await sent(controller);
    expect(await controller.diagnosePending(id)).toEqual({ kind: "waiting" });
    provider.receiptStatus = "success";
    expect((await controller.refreshStatus(id)).state).toBe("confirmed");
    expect(await controller.diagnosePending(id)).toBeNull();
  });
});

/** Holds every receipt request until release(), so two refreshes can be waiting at once (#352). */
function holdReceipts(provider: MockEip1193Provider): { release: () => void } {
  const request = provider.request.bind(provider);
  const held: (() => void)[] = [];
  provider.request = async (args) => {
    if (args.method === "eth_getTransactionReceipt") await new Promise<void>((resolve) => held.push(resolve));
    return request(args);
  };
  return { release: () => held.splice(0).forEach((r) => r()) };
}

describe("refreshes that overlap (#352)", () => {
  for (const outcome of ["success", "reverted"] as const) {
    it(`records a ${outcome} receipt once when a poll and a status check wait at the same time`, async () => {
      const { controller, provider, audit } = setup();
      provider.receiptStatus = "pending";
      const id = await sent(controller);
      provider.receiptStatus = outcome;
      const gate = holdReceipts(provider);
      const first = controller.refreshStatus(id);
      const second = controller.refreshStatus(id);
      await new Promise((r) => setTimeout(r, 0));
      gate.release();
      const [a, b] = await Promise.all([first, second]);
      const final = outcome === "success" ? "confirmed" : "reverted";
      expect(a.state).toBe(final);
      expect(b.state).toBe(final);
      expect(controller.getReview(id)?.history.filter((h) => h.state === final)).toHaveLength(1);
      const event = outcome === "success" ? "transaction.confirmed" : "transaction.failed";
      expect(audit.filter((e) => e.type === event)).toHaveLength(1);
    });
  }
});

describe("after a reload", () => {
  it("stops transfers that were with the wallet when the page closed, and leaves the rest", async () => {
    const store = new MemoryProposalStore();
    const first = setup(store);
    const waiting = await first.controller.proposeTransfer({ recipient: RAHUL, amountEth: "0.1" });
    const approved = await first.controller.proposeTransfer({ recipient: RAHUL, amountEth: "0.2" });
    if (waiting.status !== "awaiting_user_approval" || approved.status !== "awaiting_user_approval") throw new Error("setup");
    await first.controller.approve(approved.review.proposalId, approved.review.digest);

    const reloaded = setup(store);
    expect(reloaded.controller.recoverInterrupted()).toEqual([approved.review.proposalId]);
    expect(reloaded.controller.getReview(approved.review.proposalId)).toMatchObject({ state: "invalidated", error: { code: "INTERRUPTED" } });
    await expect(reloaded.controller.execute(approved.review.proposalId)).rejects.toMatchObject({ code: "INVALID_STATE" });
    // A waiting card from before the reload is kept as history but can no longer be approved.
    expect(reloaded.controller.getReview(waiting.review.proposalId)).toMatchObject({ state: "expired", canProceed: false });
    await expect(reloaded.controller.approve(waiting.review.proposalId, waiting.review.digest)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(reloaded.provider.sent).toHaveLength(0);
  });
});
