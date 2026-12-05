import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { createIntentLayerV13, type JudgeAnswer } from "../../../packages/core/intent/index.js";

const SENDER = "0x0000000000000000000000000000000000000a11";
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const YES: JudgeAnswer = { asked_in_message: 1, request_type: "request", still_wanted: true, values_match: true, verdict: "yes" };

/**
 * intent-v13 with a judge that says yes (its answer as data), citing the newest message, in the chat `chat.id`. A repeat
 * of a payment already sent needs a message after it that asks again (#493): each `propose` here is a new request.
 */
function setup() {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n ** 19n } });
  const intent = createIntentLayerV13();
  const chat = { id: "chat-a" };
  let id = 0;
  let turn = 0;
  const controller = new AccessController({
    intentLayer: intent,
    judge: async (request) => ({ ...YES, asked_in_message: request.messages.length }),
    currentChat: () => chat.id,
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true },
    addressBook: new AddressBook([{ name: "Rahul", address: RAHUL }]),
    newId: () => `p-${++id}`,
    rejectionLimit: null,
    sleep: async () => undefined,
  });
  const propose = async (text: string) => {
    intent.observeUserMessage(`t${++turn}`, text);
    const out = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.05" });
    if (out.status !== "awaiting_user_approval") throw new Error(JSON.stringify(out));
    return out.review;
  };
  const send = async (proposalId: string, digest: string) => {
    await controller.approve(proposalId, digest);
    await controller.execute(proposalId);
  };
  return { controller, intent, chat, propose, send };
}

const repeatWarnings = (warnings: readonly string[]) => warnings.filter((w) => /exactly this payment/.test(w));

describe("repeat warnings stay in one chat", () => {
  it("warns about an identical payment sent earlier in this chat, not in another chat", async () => {
    const s = setup();
    const first = await s.propose("send 0.05 eth to rahul");
    await s.send(first.proposalId, first.digest);
    const again = await s.propose("send 0.05 eth to rahul again");
    expect(repeatWarnings(again.warnings)).toEqual([
      "You already sent exactly this payment (same recipient and amount) earlier in this chat. Approve only if you want to pay it again.",
    ]);

    s.chat.id = "chat-b";
    s.intent.reset();
    const elsewhere = await s.propose("send 0.05 eth to rahul");
    expect(repeatWarnings(elsewhere.warnings)).toEqual([
      // The card from chat A is still open: that one is about two cards waiting at once, in any chat.
      "A card for exactly this payment is already open. Approve both only if you want to pay twice.",
    ]);
  });
});
