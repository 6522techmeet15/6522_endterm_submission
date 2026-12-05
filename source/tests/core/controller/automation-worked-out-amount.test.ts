/**
 * #473: a recurring or scheduled payment of a worked-out amount ("10% of my ETH every month"). The model reads the
 * balance and works the amount out with compute_amount, as for a transfer; the permission then holds that fixed
 * amount, and the card's tick says it is not worked out again later.
 */
import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { WalletAutomations } from "../../../packages/core/automations/service.js";
import type { AutomationProposeOutcome } from "../../../packages/core/automations/types.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { createIntentLayerV13 } from "../../../packages/core/intent/index.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";
import { AgentToolRegistry } from "../../../packages/core/tools/registry.js";
import type { Address } from "../../../packages/core/wallet/types.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { TEST_FRAMEWORK } from "../automations/permission-requests.test-helpers.js";

const SENDER = "0x0000000000000000000000000000000000000a11" as Address;
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const SAM = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
const APP_KEY = "0x976EA74026E726554dB657fA54763abd0C3a0aa9" as Address;
const ONE_ETH = 10n ** 18n;

function setup() {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n * ONE_ETH } });
  // Already MetaMask's smart account: a permission is sent only from one (WalletAutomations.confirm).
  provider.code.set(SENDER.toLowerCase(), `0xef0100${TEST_FRAMEWORK.statelessDelegator.slice(2).toLowerCase()}`);
  const wallet = new Eip1193Wallet(provider);
  const intent = createIntentLayerV13();
  const addressBook = new AddressBook([
    { name: "Rahul", address: RAHUL },
    { name: "Sam", address: SAM },
  ]);
  const now = () => Date.UTC(2027, 0, 15);
  let turn = 0;
  let latest = "";
  const controller = new AccessController({
    intentLayer: intent,
    wallet,
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: ONE_ETH, requireApproval: true },
    addressBook,
    now,
    sleep: async () => undefined,
    currentUserRequest: () => latest,
    // A judge that says yes: v13's judge is a model call, and this file tests the card, not the judge.
    judge: async (r) => ({ asked_in_message: r.messages.length, request_type: "request", still_wanted: true, values_match: true, verdict: "yes" }),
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
  const says = (text: string) => {
    latest = text;
    intent.observeUserMessage(`t${++turn}`, text);
  };
  const registry = new AgentToolRegistry(controller.agentPort(), addressBook);
  /** The model calls compute_amount: the registry works it out, and the page reports the call to the layer. */
  const compute = async (expression: string) => {
    const args = JSON.stringify({ expression });
    const result = await registry.dispatch("compute_amount", args);
    intent.observeToolResult(`t${turn}`, "compute_amount", result, args);
    return result;
  };
  /** The model called get_balances: the page reports the result to the layer. */
  const balances = (balance: string) =>
    intent.observeToolResult(`t${turn}`, "get_balances", { ok: true, result: { owner: SENDER, chainId: 31337, eth: { balance, balanceWei: "" }, tokens: [] } });
  return { automations, port: automations.agentPort(), says, balances, compute };
}

async function card(outcome: Promise<AutomationProposeOutcome>): Promise<string> {
  const o = await outcome;
  if (o.status !== "awaiting_user_in_wallet") throw new Error(`expected a card, got ${JSON.stringify(o)}`);
  return o.requestId;
}

describe("recurring and scheduled payments of a worked-out amount (#473)", () => {
  it("10% of my ETH every month: a card for the computed amount, whose tick says the amount is fixed", async () => {
    const s = setup();
    s.says("pay Rahul 10% of my ETH every month until 2027-12-31");
    s.balances("0.5");
    await s.compute("0.5 * 10 / 100");
    const id = await card(s.port.proposeRecurringPayment({ recipient: "Rahul", amount: "0.05", every: "30 days", endDate: "2027-12-31" }));
    const ticks = s.automations.get(id).confirmations ?? [];
    expect(ticks.map((t) => t.field)).toEqual(["amount"]);
    expect(ticks[0]!.prompt).toMatch(/worked it out as 0\.5 × 10 ÷ 100 = 0\.05 ETH/);
    expect(ticks[0]!.prompt).toMatch(/fixed amount, the same each time: it is not worked out again from my balance later/);
  });

  it("half my ETH next month: the scheduled payment's tick says the amount is worked out now", async () => {
    const s = setup();
    s.says("pay Rahul half my ETH on 2027-02-15");
    s.balances("0.5");
    await s.compute("0.5 / 2");
    const id = await card(s.port.proposeScheduledPayment({ recipient: "Rahul", amount: "0.25", date: "2027-02-15" }));
    const [tick] = s.automations.get(id).confirmations ?? [];
    expect(tick?.field).toBe("amount");
    expect(tick?.prompt).toMatch(/worked out now: it is not worked out again from my balance on the payment date/);
  });

  it("an amount the user typed has no tick to add to", async () => {
    const s = setup();
    s.says("pay Rahul 0.05 ETH every week until 2027-12-31");
    const id = await card(s.port.proposeRecurringPayment({ recipient: "Rahul", amount: "0.05", every: "week", endDate: "2027-12-31" }));
    expect(s.automations.get(id).confirmations ?? []).toEqual([]);
  });

  it("a percentage passed as the amount, with no compute_amount call, makes no card", async () => {
    const s = setup();
    s.says("pay Rahul 10% of my ETH every month until 2027-12-31");
    const o = await s.port.proposeRecurringPayment({ recipient: "Rahul", amount: "10%", every: "30 days", endDate: "2027-12-31" });
    expect(o.status).not.toBe("awaiting_user_in_wallet");
  });
});
