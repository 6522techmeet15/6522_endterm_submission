import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { createIntentLayerV13, type JudgeAnswer, type JudgeRequest } from "../../../packages/core/intent/index.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import type { Address } from "../../../packages/core/wallet/types.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";

const SENDER = "0x0000000000000000000000000000000000000a11" as Address;
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const PRIYA = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
const YES: JudgeAnswer = { asked_in_message: 1, request_type: "request", still_wanted: true, values_match: true, verdict: "yes" };

/** intent-v13 with a judge that records each call: one payment at a time, or several at once. */
function setup(many: (requests: readonly JudgeRequest[]) => Promise<readonly JudgeAnswer[]> = async (r) => r.map(() => YES)) {
  const one: JudgeRequest[] = [];
  const batches: (readonly JudgeRequest[])[] = [];
  const intent = createIntentLayerV13();
  const controller = new AccessController({
    intentLayer: intent,
    judge: async (request) => {
      one.push(request);
      return YES;
    },
    judgeMany: async (requests) => {
      batches.push(requests);
      return many(requests);
    },
    wallet: new Eip1193Wallet(new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n ** 19n } })),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true },
    addressBook: new AddressBook([
      { name: "Rahul", address: RAHUL },
      { name: "Priya", address: PRIYA },
    ]),
    sleep: async () => undefined,
  });
  intent.observeUserMessage("t1", "send 0.01 eth to rahul and 0.02 eth to priya");
  return { controller, one, batches };
}

const PAYMENTS = [
  { recipient: "Rahul", amountEth: "0.01" },
  { recipient: "Priya", amountEth: "0.02" },
];

describe("several payments of one step: one judge call", () => {
  it("asks the judge about both payments at once, then proposes each with its kept answer", async () => {
    const s = setup();
    const release = await s.controller.primeTransferJudges(PAYMENTS);
    const outs = [await s.controller.proposeTransfer(PAYMENTS[0]), await s.controller.proposeTransfer(PAYMENTS[1])];
    release();
    expect(outs.map((o) => o.status)).toEqual(["awaiting_user_approval", "awaiting_user_approval"]);
    expect(s.batches).toHaveLength(1);
    expect(s.batches[0]!.map((r) => ("amount" in r.proposal ? r.proposal.amount : ""))).toEqual(["0.01 ETH", "0.02 ETH"]);
    expect(s.one).toEqual([]);
  });

  it("asks each payment on its own when the batched call fails, and priming creates nothing", async () => {
    const s = setup(async () => {
      throw new Error("down");
    });
    await s.controller.primeTransferJudges(PAYMENTS);
    expect(s.controller.listReviews()).toEqual([]);
    await s.controller.proposeTransfer(PAYMENTS[0]);
    await s.controller.proposeTransfer(PAYMENTS[1]);
    expect(s.batches).toHaveLength(1);
    expect(s.one.map((r) => ("amount" in r.proposal ? r.proposal.amount : ""))).toEqual(["0.01 ETH", "0.02 ETH"]);
  });

  it("a batch payment asks the judge once for all of its payments", async () => {
    const s = setup();
    const out = await s.controller.agentPort().proposeBatchPayment({ payments: [{ recipient: "Rahul", amount: "0.01" }, { recipient: "Priya", amount: "0.02" }] });
    expect(out.status).toBe("awaiting_user_approval");
    expect(s.batches).toHaveLength(1);
    expect(s.one).toEqual([]);
  });

  it("says why the payments cannot be sent together in one sentence, without a doubled full stop (#354)", async () => {
    const s = setup();
    // The mock wallet cannot send calls together, so the cards stand on their own.
    const out = await s.controller.agentPort().proposeBatchPayment({ payments: [{ recipient: "Rahul", amount: "0.01" }, { recipient: "Priya", amount: "0.02" }] });
    const message = "message" in out ? String(out.message) : "";
    expect(message).toMatch(/cannot be sent together \([^)]*[^.]\)\. The user approves each card on its own/);
    expect(message).not.toContain(".)");
  });
});
