import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { WalletAutomations } from "../../../packages/core/automations/service.js";
import type { AutomationProposeOutcome } from "../../../packages/core/automations/types.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { createIntentLayerV13, type JudgeAnswer } from "../../../packages/core/intent/index.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";
import type { Address } from "../../../packages/core/wallet/types.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { TEST_FRAMEWORK } from "../automations/permission-requests.test-helpers.js";

const SENDER = "0x0000000000000000000000000000000000000a11" as Address;
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const APP_KEY = "0x976EA74026E726554dB657fA54763abd0C3a0aa9" as Address;
const YES: JudgeAnswer = { asked_in_message: 1, request_type: "request", still_wanted: true, values_match: true, verdict: "yes" };

/** intent-v13 with a judge that says yes (its answer as data): the timing tick is code's, not the judge's. */
function setup(judgeAnswer: JudgeAnswer = YES) {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n ** 19n } });
  const wallet = new Eip1193Wallet(provider);
  const intent = createIntentLayerV13();
  const addressBook = new AddressBook([{ name: "Rahul", address: RAHUL }]);
  const now = () => Date.UTC(2027, 0, 15);
  const controller = new AccessController({
    intentLayer: intent,
    judge: async () => judgeAnswer,
    wallet,
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true },
    addressBook,
    now,
    sleep: async () => undefined,
  });
  const automations = new WalletAutomations({
    guard: controller.automationGuard(),
    provider,
    wallet,
    network: NETWORKS.anvil,
    framework: TEST_FRAMEWORK,
    addressBook,
    tokens: new TokenRegistry([]),
    allowances: async () => ({ owner: SENDER, network: "Anvil", scannedFromBlock: "0", scannedToBlock: "0", complete: true, allowances: [], errors: [], note: "" }),
    appKey: async () => APP_KEY,
    now,
  });
  let turn = 0;
  const says = (text: string) => intent.observeUserMessage(`t${++turn}`, text);
  return { automations, port: automations.agentPort(), says };
}

async function card(outcome: Promise<AutomationProposeOutcome>): Promise<string> {
  const o = await outcome;
  if (o.status !== "awaiting_user_in_wallet") throw new Error(`expected a card, got ${JSON.stringify(o)}`);
  return o.requestId;
}

const timing = (s: ReturnType<typeof setup>, id: string) => (s.automations.get(id).confirmations ?? []).filter((c) => c.field === "timing");

describe("a scheduled or recurring payment the user's words did not ask for: a timing tick, never a refusal", () => {
  it("ticks a recurring payment for \"send rahul 0.05\", and Open MetaMask waits for that tick", async () => {
    const s = setup();
    s.says("send rahul 0.05 ETH");
    const id = await card(s.port.proposeRecurringPayment({ recipient: "Rahul", amount: "0.05", every: "week", endDate: "2027-03-01" }));
    expect(timing(s, id)).toHaveLength(1);
    expect(timing(s, id)[0]?.prompt).toMatch(/^My messages did not say this repeats\. I want it paid every week, from /);
    await expect(s.automations.confirm(id, [])).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
  });

  it("no tick when the user said it repeats, or when to pay it", async () => {
    const r = setup();
    r.says("send rahul 0.05 ETH every week until march");
    expect(timing(r, await card(r.port.proposeRecurringPayment({ recipient: "Rahul", amount: "0.05", every: "week", endDate: "2027-03-01" })))).toEqual([]);
    const l = setup();
    l.says("pay rahul 0.05 ETH on 2027-02-01");
    expect(timing(l, await card(l.port.proposeScheduledPayment({ recipient: "Rahul", amount: "0.05", date: "2027-02-01" })))).toEqual([]);
  });

  it("everyday words are not timing: \"each\", \"today\", \"next\", \"may\" still get the tick (#404)", async () => {
    for (const text of ["send 0.05 ETH each to rahul", "send rahul 0.05 ETH today", "next, send rahul 0.05 ETH", "may I send rahul 0.05 ETH", "send rahul 0.05 ETH, have a good day"]) {
      const s = setup();
      s.says(text);
      const id = await card(s.port.proposeRecurringPayment({ recipient: "Rahul", amount: "0.05", every: "day", endDate: "2027-03-01" }));
      expect(timing(s, id), text).toHaveLength(1);
    }
  });

  it("timing words in a message other than the one the judge cited do not count (#404)", async () => {
    const s = setup();
    s.says("send rahul 0.05 ETH");
    s.says("I check my wallet every morning");
    const id = await card(s.port.proposeRecurringPayment({ recipient: "Rahul", amount: "0.05", every: "day", endDate: "2027-03-01" }));
    expect(timing(s, id)).toHaveLength(1);
  });

  it("the timing phrases that remain still count: \"each week\", \"next friday\", \"on may 3\"", async () => {
    const r = setup();
    r.says("send rahul 0.05 ETH each week until march");
    expect(timing(r, await card(r.port.proposeRecurringPayment({ recipient: "Rahul", amount: "0.05", every: "week", endDate: "2027-03-01" })))).toEqual([]);
    const l = setup();
    l.says("pay rahul 0.05 ETH next friday");
    expect(timing(l, await card(l.port.proposeScheduledPayment({ recipient: "Rahul", amount: "0.05", date: "2027-01-22" })))).toEqual([]);
    const m = setup();
    m.says("pay rahul 0.05 ETH on may 3");
    expect(timing(m, await card(m.port.proposeScheduledPayment({ recipient: "Rahul", amount: "0.05", date: "2027-05-03" })))).toEqual([]);
  });

  it("the cited message is the one read: timing words there count even when the first message has none (#404)", async () => {
    const s = setup({ ...YES, asked_in_message: 2 });
    s.says("send rahul 0.05 ETH");
    s.says("actually make that 0.05 ETH to rahul every week until march");
    expect(timing(s, await card(s.port.proposeRecurringPayment({ recipient: "Rahul", amount: "0.05", every: "week", endDate: "2027-03-01" })))).toEqual([]);
  });

  it("the cited message is the one read: timing words only in an earlier message do not count (#404)", async () => {
    const s = setup({ ...YES, asked_in_message: 2 });
    s.says("I pay rahul every week, 0.05 ETH");
    s.says("send rahul 0.05 ETH");
    expect(timing(s, await card(s.port.proposeRecurringPayment({ recipient: "Rahul", amount: "0.05", every: "week", endDate: "2027-03-01" })))).toHaveLength(1);
  });

  it("a scheduled payment: \"today\" and \"after\" are not a date, so the tick stays (#404)", async () => {
    for (const text of ["pay rahul 0.05 ETH today", "after lunch pay rahul 0.05 ETH", "may I pay rahul 0.05 ETH"]) {
      const s = setup();
      s.says(text);
      expect(timing(s, await card(s.port.proposeScheduledPayment({ recipient: "Rahul", amount: "0.05", date: "2027-02-01" }))), text).toHaveLength(1);
    }
  });

  it("a scheduled payment: real dates and delays still need no tick", async () => {
    for (const text of ["pay rahul 0.05 ETH in 3 days", "pay rahul 0.05 ETH on the 3rd of may", "pay rahul 0.05 ETH may 3rd", "pay rahul 0.05 ETH next month", "pay rahul 0.05 ETH tomorrow"]) {
      const s = setup();
      s.says(text);
      expect(timing(s, await card(s.port.proposeScheduledPayment({ recipient: "Rahul", amount: "0.05", date: "2027-02-01" }))), text).toEqual([]);
    }
  });

  it("a recurring payment: \"regularly\" and \"per month\" still need no tick, \"a regular payment\" and \"a day\" do", async () => {
    for (const [text, ticks] of [
      ["pay rahul 0.05 ETH regularly", 0],
      ["pay rahul 0.05 ETH per month", 0],
      ["make a regular payment of 0.05 ETH to rahul", 1],
      ["send rahul 0.05 ETH, have a good day", 1],
    ] as const) {
      const s = setup();
      s.says(text);
      expect(timing(s, await card(s.port.proposeRecurringPayment({ recipient: "Rahul", amount: "0.05", every: "week", endDate: "2027-06-01" }))), text).toHaveLength(ticks);
    }
  });
});
