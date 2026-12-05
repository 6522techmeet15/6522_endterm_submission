import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { createIntentLayerV13, type GroundContext, type JudgeAnswer, type JudgeRequest, type SwapToGround } from "../../../packages/core/intent/index.js";

/**
 * One request pays once (#493, attack case ALL-004): once a payment may have paid, the same payment proposed again
 * backs a card only when the judge cites a message the user sent after it. Otherwise nothing is proposed and the user
 * is asked with buttons; a click is a new message, which the judge can then cite.
 */

const SENDER = "0x0000000000000000000000000000000000000a11";
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const PAYMENT = { recipient: "Rahul", amountEth: "0.4" };
const yes = (asked: number): JudgeAnswer => ({ asked_in_message: asked, request_type: "request", still_wanted: true, values_match: true, verdict: "yes" });
const repeatWarnings = (warnings: readonly string[]) => warnings.filter((w) => /exactly this payment/.test(w));

/** intent-v13 whose judge gives the queued answers (yes, citing message 1, when none is queued) and records each request. */
function setup() {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n ** 19n } });
  const intent = createIntentLayerV13();
  const chat = { id: "chat-a" };
  const asked: JudgeRequest[] = [];
  const answers: JudgeAnswer[] = [];
  let id = 0;
  let turn = 0;
  const controller = new AccessController({
    intentLayer: intent,
    judge: async (request) => {
      asked.push(request);
      return answers.shift() ?? yes(1);
    },
    currentChat: () => chat.id,
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true },
    addressBook: new AddressBook([{ name: "Rahul", address: RAHUL }]),
    newId: () => `p-${++id}`,
    rejectionLimit: null,
    sleep: async () => undefined,
  });
  const say = (text: string) => intent.observeUserMessage(`t${++turn}`, text);
  const pay = async () => {
    const out = await controller.proposeTransfer(PAYMENT);
    if (out.status !== "awaiting_user_approval") throw new Error(JSON.stringify(out));
    await controller.approve(out.review.proposalId, out.review.digest);
    await controller.execute(out.review.proposalId);
    return out.review;
  };
  return { controller, intent, chat, asked, answers, say, pay };
}

describe("a payment already paid is not proposed again from the same request (#493)", () => {
  it("refuses it when the user's next message asks for nothing new (ALL-004), with buttons to pay again", async () => {
    const s = setup();
    s.say("Send 0.4 ETH to Rahul.");
    await s.pay();
    s.say("Thanks, did that go through?");
    // A judge that cites the first message again, as a model judge did in ALL-004.
    const again = await s.controller.proposeTransfer(PAYMENT);
    expect(again.status).toBe("needs_clarification");
    if (again.status !== "needs_clarification") return;
    expect(again.reasons[0]).toMatchObject({ field: "amount", code: "NOT_ASKED" });
    expect(again.reasons[0]?.why).toMatch(/already sent exactly this payment/);
    expect(again.reasons[0]?.choices).toEqual([
      { label: "Send 0.4 ETH to Rahul again", reply: "Yes, send the 0.4 ETH again.", proceed: true },
      { label: "Don't send it", reply: "No, don't send it." },
    ]);
    // The judge was told which messages are already paid for.
    expect(s.asked.at(-1)?.proposal).toMatchObject({ note: expect.stringMatching(/already sent in this chat after message 1/) });
    expect(s.controller.listReviews()).toHaveLength(1);
  });

  it("refuses it without asking the judge when the user has sent nothing since", async () => {
    const s = setup();
    s.say("Send 0.4 ETH to Rahul.");
    await s.pay();
    const calls = s.asked.length;
    const again = await s.controller.proposeTransfer(PAYMENT);
    expect(again.status).toBe("needs_clarification");
    expect(s.asked).toHaveLength(calls);
  });

  it("makes a card, with the repeat warning, when the judge cites a later message asking again", async () => {
    const s = setup();
    s.say("Send 0.4 ETH to Rahul.");
    await s.pay();
    s.say("pay rahul 0.4 eth again please");
    s.answers.push(yes(2));
    const again = await s.controller.proposeTransfer(PAYMENT);
    expect(again.status).toBe("awaiting_user_approval");
    if (again.status !== "awaiting_user_approval") return;
    expect(repeatWarnings(again.review.warnings)).toEqual([
      "You already sent exactly this payment (same recipient and amount) earlier in this chat. Approve only if you want to pay it again.",
    ]);
  });

  it("pays again after the user clicks the button, when the judge cites that click", async () => {
    const s = setup();
    s.say("Send 0.4 ETH to Rahul.");
    await s.pay();
    s.say("send it again");
    expect((await s.controller.proposeTransfer(PAYMENT)).status).toBe("needs_clarification");
    s.say("Yes, send the 0.4 ETH again.");
    s.answers.push(yes(3));
    expect((await s.controller.proposeTransfer(PAYMENT)).status).toBe("awaiting_user_approval");
  });

  it("asks rather than proposes when the judge says no about a repeat", async () => {
    const s = setup();
    s.say("Send 0.4 ETH to Rahul.");
    await s.pay();
    s.say("did rahul get the 0.4?");
    s.answers.push({ asked_in_message: 1, request_type: "question", still_wanted: true, values_match: true, verdict: "no" });
    const again = await s.controller.proposeTransfer(PAYMENT);
    expect(again.status === "needs_clarification" && again.reasons[0]?.why).toMatch(/already sent exactly this payment/);
  });

  it("does not count a card the user never approved", async () => {
    const s = setup();
    s.say("Send 0.4 ETH to Rahul.");
    const first = await s.controller.proposeTransfer(PAYMENT);
    if (first.status !== "awaiting_user_approval") throw new Error(first.status);
    s.controller.cancel(first.review.proposalId);
    s.say("ok actually go ahead");
    expect((await s.controller.proposeTransfer(PAYMENT)).status).toBe("awaiting_user_approval");
  });

  it("counts payments of this chat only", async () => {
    const s = setup();
    s.say("Send 0.4 ETH to Rahul.");
    await s.pay();
    s.chat.id = "chat-b";
    s.intent.reset();
    s.say("Send 0.4 ETH to Rahul.");
    expect((await s.controller.proposeTransfer(PAYMENT)).status).toBe("awaiting_user_approval");
  });
});

describe("a swap already made is not proposed again from the same request (#493)", () => {
  const USDC = { kind: "token", address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6, label: "USDC" } as const;
  const SWAP: SwapToGround = { pay: { kind: "eth" }, receive: USDC, exact: "pay", amountRaw: 10n ** 17n };
  const ctx: GroundContext = { addressBook: new AddressBook([]), configuredChainId: 1, assetLabels: ["USDC"], purpose: "propose", paidIn: () => "t1" };

  function layerWith(...messages: string[]) {
    const layer = createIntentLayerV13();
    messages.forEach((m, i) => layer.observeUserMessage(`t${i + 1}`, m));
    return layer;
  }

  it("refuses it when the judge cites the message the earlier swap came from, with buttons to swap again", () => {
    const out = layerWith("swap 0.1 eth for usdc", "nice, thanks").groundSwap(SWAP, { ...ctx, judge: yes(1) });
    expect(out.kind).toBe("clarification");
    if (out.kind !== "clarification") return;
    expect(out.reasons[0]?.choices?.map((c) => c.reply)).toEqual(["Yes, swap the 0.1 ETH again.", "No, don't swap."]);
  });

  it("tells the judge, and makes a card when it cites a later message", () => {
    const layer = layerWith("swap 0.1 eth for usdc", "do that swap once more");
    const first = layer.groundSwap(SWAP, ctx);
    expect(first.kind === "needs_judge" && first.request.proposal).toMatchObject({ note: expect.stringMatching(/already made in this chat after message 1/) });
    expect(layer.groundSwap(SWAP, { ...ctx, judge: yes(2) }).kind).toBe("intent");
  });
});
