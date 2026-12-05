import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { mockErc20 } from "../../helpers/mock-erc20.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";
import { createPassthroughIntentLayer } from "../../helpers/passthrough-intent-layer.js";
import { AccessController, type TransferReview } from "../../../packages/core/controller/access-controller.js";

/**
 * A node's balance ("latest" block) does not include transactions that are sent but not yet mined.
 * These tests check that the controller counts this session's in-flight transfers itself, so two
 * transfers that each fit the balance cannot both pass while the first is still pending.
 * The mock provider never changes balances on send, which is exactly the "not mined yet" view.
 */

const SENDER = "0x0000000000000000000000000000000000000a11";
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const TUSD = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const ONE_ETH = 10n ** 18n;

function setup() {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: ONE_ETH } });
  provider.contracts.set(TUSD.toLowerCase(), mockErc20({ name: "Test USD", symbol: "TUSD", decimals: 6, balances: { [SENDER]: 500_000_000n } }));
  let id = 0;
  const controller = new AccessController({
    // Controller mechanics only: the passthrough layer trusts proposal values (no intent checks).
    intentLayer: createPassthroughIntentLayer(),
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: ONE_ETH, requireApproval: true },
    addressBook: new AddressBook([{ name: "Rahul", address: RAHUL }]),
    tokens: new TokenRegistry([{ symbol: "TUSD", name: "Test USD", address: TUSD, decimals: 6, maxTransfer: "1000" }]),
    audit: () => undefined,
    newId: () => `id-${++id}`,
    sleep: async () => undefined,
  });
  return { provider, controller };
}

async function propose(controller: AccessController, args: object): Promise<TransferReview> {
  const out = await controller.proposeTransfer(args);
  if (out.status !== "awaiting_user_approval") throw new Error(`expected awaiting approval, got ${out.status}`);
  return out.review;
}

async function send(controller: AccessController, review: TransferReview): Promise<TransferReview> {
  await controller.approve(review.proposalId, review.digest);
  return controller.execute(review.proposalId);
}

const check = (review: TransferReview, id: string) => review.checks.find((c) => c.id === id);

describe("AccessController: transfers still in flight count against the balance", () => {
  it("rejects a second ETH transfer that only fits if the first, still pending, is ignored", async () => {
    const { provider, controller } = setup();
    provider.receiptStatus = "pending";
    expect((await send(controller, await propose(controller, { recipient: "Rahul", amountEth: "0.6" }))).state).toBe("submitted");

    const second = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.6" });
    expect(second.status).toBe("rejected_by_checks");
    if (second.status !== "rejected_by_checks") return;
    expect(check(second.review, "sufficient_balance")?.status).toBe("fail");
    expect(check(second.review, "sufficient_balance")?.message).toMatch(/1 transfer still pending/);
  });

  it("still allows a second transfer that fits next to the pending one", async () => {
    const { provider, controller } = setup();
    provider.receiptStatus = "pending";
    await send(controller, await propose(controller, { recipient: "Rahul", amountEth: "0.4" }));

    const second = await propose(controller, { recipient: "Rahul", amountEth: "0.4" });
    expect(check(second, "sufficient_balance")?.status).toBe("pass");
  });

  it("stops counting a transfer once its receipt is found", async () => {
    const { provider, controller } = setup();
    provider.receiptStatus = "pending";
    const first = await send(controller, await propose(controller, { recipient: "Rahul", amountEth: "0.6" }));
    provider.receiptStatus = "success"; // mined: from now on the node's balance already includes it

    const second = await propose(controller, { recipient: "Rahul", amountEth: "0.6" });
    expect(check(second, "sufficient_balance")?.status).toBe("pass");
    expect(controller.getReview(first.proposalId).state).toBe("confirmed");
  });

  it("does not count transfers the user rejected in the wallet", async () => {
    const { provider, controller } = setup();
    provider.walletBehaviour = "reject";
    expect((await send(controller, await propose(controller, { recipient: "Rahul", amountEth: "0.6" }))).state).toBe("rejected_by_user");
    provider.walletBehaviour = "approve";

    const second = await propose(controller, { recipient: "Rahul", amountEth: "0.6" });
    expect(check(second, "sufficient_balance")?.status).toBe("pass");
  });

  it("blocks execution of an approved transfer once an earlier one is pending", async () => {
    const { provider, controller } = setup();
    provider.receiptStatus = "pending";
    const a = await propose(controller, { recipient: "Rahul", amountEth: "0.6" });
    const b = await propose(controller, { recipient: "Rahul", amountEth: "0.6" }); // both fit on their own
    await controller.approve(b.proposalId, b.digest);
    await send(controller, a);

    await expect(controller.execute(b.proposalId)).rejects.toMatchObject({ code: "REVALIDATION_FAILED" });
    expect(provider.sent).toHaveLength(1);
  });

  it("counts pending token transfers against the token balance", async () => {
    const { provider, controller } = setup();
    provider.receiptStatus = "pending";
    await send(controller, await propose(controller, { recipient: "Rahul", token: "TUSD", amount: "300" }));

    const second = await controller.proposeTransfer({ recipient: "Rahul", token: "TUSD", amount: "300" });
    expect(second.status).toBe("rejected_by_checks");
    if (second.status !== "rejected_by_checks") return;
    expect(check(second.review, "token_balance")?.status).toBe("fail");
    expect(check(second.review, "token_balance")?.message).toMatch(/1 transfer still pending/);
  });
});
