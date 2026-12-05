import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { WalletAutomations } from "../../../packages/core/automations/service.js";
import type { AutomationProposeOutcome } from "../../../packages/core/automations/types.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { createIntentLayerV12 } from "../../../packages/core/intent/index.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";
import { AgentToolRegistry } from "../../../packages/core/tools/registry.js";
import type { Address } from "../../../packages/core/wallet/types.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { fakePriceFeed } from "../../helpers/mock-price-feed.js";
import { ANVIL_PRICE_FEED } from "../../../packages/shared/config/price-feeds.js";
import { TEST_FRAMEWORK } from "../automations/permission-requests.test-helpers.js";

const SENDER = "0x0000000000000000000000000000000000000a11" as Address;
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const SAM = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
const STRANGER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address;
const APP_KEY = "0x976EA74026E726554dB657fA54763abd0C3a0aa9" as Address;
const ONE_ETH = 10n ** 18n;

function setup() {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n * ONE_ETH } });
  // Already MetaMask's smart account: a permission is sent only from one (WalletAutomations.confirm).
  provider.code.set(SENDER.toLowerCase(), `0xef0100${TEST_FRAMEWORK.statelessDelegator.slice(2).toLowerCase()}`);
  const wallet = new Eip1193Wallet(provider);
  const intent = createIntentLayerV12();
  const addressBook = new AddressBook([
    { name: "Rahul", address: RAHUL },
    { name: "Sam", address: SAM },
  ]);
  const clock = { now: Date.UTC(2027, 0, 15) };
  const now = () => clock.now;
  let turn = 0;
  const controller = new AccessController({
    intentLayer: intent,
    wallet,
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: ONE_ETH, requireApproval: true },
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
  const says = (text: string) => intent.observeUserMessage(`t${++turn}`, text);
  return { provider, controller, automations, port: automations.agentPort(), intent, clock, says };
}

async function card(outcome: Promise<AutomationProposeOutcome>): Promise<string> {
  const o = await outcome;
  if (o.status !== "awaiting_user_in_wallet") throw new Error(`expected a card, got ${JSON.stringify(o)}`);
  return o.requestId;
}

describe("MetaMask automations go through the transfer checks", () => {
  it("a scheduled payment the user asked for gets a card that shows the checks it passed", async () => {
    const s = setup();
    s.says("pay Rahul 0.05 ETH on 2027-02-01");
    const id = await card(s.port.proposeScheduledPayment({ recipient: "Rahul", amount: "0.05", date: "2027-02-01" }));
    const checks = s.automations.get(id).checks ?? [];
    expect(checks.find((c) => c.id === "recipient_source")?.status).toBe("pass");
    expect(checks.find((c) => c.id === "policy_spending_limit")?.status).toBe("pass");
    expect(checks.some((c) => c.id === "sufficient_balance")).toBe(false);
  });

  it("refuses a recipient or an amount the user never chose", async () => {
    const s = setup();
    s.says("pay Rahul 0.05 ETH on 2027-02-01");
    expect((await s.port.proposeScheduledPayment({ recipient: STRANGER, amount: "0.05", date: "2027-02-01" })).status).toBe("needs_clarification");
    expect((await s.port.proposeScheduledPayment({ recipient: "Rahul", amount: "0.5", date: "2027-02-01" })).status).toBe("needs_clarification");
    expect(s.automations.requests()).toHaveLength(0);
  });

  it("refuses an amount over the spending limit, and repeated refusals pause new requests", async () => {
    const s = setup();
    for (let i = 0; i < 3; i++) {
      s.says("pay Rahul 2 ETH every week until 2027-03-01");
      const o = await s.port.proposeRecurringPayment({ recipient: "Rahul", amount: "2", every: "week", endDate: "2027-03-01" });
      expect(o).toMatchObject({ status: "invalid", error: { code: "CHECKS_FAILED" } });
    }
    s.says("pay Rahul 0.05 ETH on 2027-02-01");
    const paused = await s.port.proposeScheduledPayment({ recipient: "Rahul", amount: "0.05", date: "2027-02-01" });
    expect(paused).toMatchObject({ status: "invalid", error: { code: "PROPOSALS_PAUSED" } });
    expect(s.controller.proposalPause().paused).toBe(true);
  });

  it("Open MetaMask checks again: a lowered limit stops the card", async () => {
    const s = setup();
    s.says("pay Rahul 0.5 ETH on 2027-02-01");
    const id = await card(s.port.proposeScheduledPayment({ recipient: "Rahul", amount: "0.5", date: "2027-02-01" }));
    s.controller.setAgentSpendingLimit(ONE_ETH / 10n);
    await expect(s.automations.confirm(id)).rejects.toMatchObject({ code: "REVALIDATION_FAILED" });
    expect(s.automations.get(id).state).toBe("failed");
  });

  it("Open MetaMask still works after the user left the chat and came back", async () => {
    const s = setup();
    s.says("pay Rahul 0.05 ETH on 2027-02-01");
    const left = await card(s.port.proposeScheduledPayment({ recipient: "Rahul", amount: "0.05", date: "2027-02-01" }));
    s.intent.reset();
    const methods: string[] = [];
    const request = s.provider.request.bind(s.provider);
    s.provider.request = ((a: { method: string }) => {
      methods.push(a.method);
      return request(a as never);
    }) as typeof s.provider.request;
    await s.automations.confirm(left).catch((e: { code?: string }) => {
      if (e.code === "REVALIDATION_FAILED" || e.code === "CONFIRMATION_REQUIRED") throw e;
    });
    expect(methods).toContain("wallet_requestExecutionPermissions");
  });

  it("Open MetaMask is refused once the card expired", async () => {
    const s = setup();
    s.says("pay Sam 0.05 ETH on 2027-02-01");
    const late = await card(s.port.proposeScheduledPayment({ recipient: "Sam", amount: "0.05", date: "2027-02-01" }));
    s.clock.now += 11 * 60_000;
    await expect(s.automations.confirm(late)).rejects.toMatchObject({ code: "PROPOSAL_EXPIRED" });
  });

  it("the agent's panic button cannot move balances anywhere", async () => {
    const s = setup();
    const o = await s.port.proposePanicButton({ backupAddress: STRANGER });
    expect(o).toMatchObject({ status: "invalid", error: { code: "INVALID_ARGUMENTS" } });
  });
});

describe("propose_batch_payment", () => {
  it("proposes each payment like propose_transfer and groups them", async () => {
    const s = setup();
    s.provider.atomicStatus = "supported";
    s.says("pay Rahul 0.1 ETH and Sam 0.2 ETH");
    const o = await s.controller.agentPort().proposeBatchPayment({ payments: [{ recipient: "Rahul", amount: "0.1" }, { recipient: "Sam", amount: "0.2" }] });
    expect(o, JSON.stringify(o)).toMatchObject({ status: "awaiting_user_approval" });
    expect("memberIds" in o && o.memberIds).toHaveLength(2);
  });

  it("proposes none of them when one is refused", async () => {
    const s = setup();
    s.says("pay Rahul 0.1 ETH and Sam 0.2 ETH");
    const o = await s.controller.agentPort().proposeBatchPayment({ payments: [{ recipient: "Rahul", amount: "0.1" }, { recipient: STRANGER, amount: "0.2" }] });
    expect(o.status).toBe("needs_clarification");
    expect(s.controller.getRecentActivity().proposals.every((p) => p.state !== "awaiting_user_approval")).toBe(true);
  });
});

describe("a dollar amount paid in ETH (amountUsd)", () => {
  /** The setup above with the app's own ETH / USD feed at $3,000, updated a minute ago. */
  function withFeed() {
    const s = setup();
    const feed = fakePriceFeed({ answer: 3000_00000000n, updatedAt: s.clock.now / 1000 - 60 });
    s.provider.contracts.set(ANVIL_PRICE_FEED.ethUsd.toLowerCase(), feed.contract);
    return { ...s, feed };
  }
  // $20 at 1 ETH = $3,000, rounded up to the next wei.
  const TWENTY_DOLLARS_WEI = 6666666666666667n;
  const periodAmount = (s: ReturnType<typeof withFeed>, id: string) => {
    const request = s.automations.get(id).request;
    return request.method === "wallet_requestExecutionPermissions" && request.permission.kind === "periodic" ? request.permission.periodAmount : undefined;
  };

  it("a scheduled payment converts the dollars once, at the feed price, and the card says so", async () => {
    const s = withFeed();
    s.says("pay Rahul $20 on 2027-02-01");
    const id = await card(s.port.proposeScheduledPayment({ recipient: "Rahul", amountUsd: "20", date: "2027-02-01" }));
    const view = s.automations.get(id);
    expect(periodAmount(s, id)).toBe(TWENTY_DOLLARS_WEI);
    expect(view.details.find((d) => d.label === "Dollar amount")?.value).toMatch(/^\$20\.00 converted to .* at 1 ETH = \$3,000\.00 \(Local test price feed\), rounded up\./);
    expect(view.checks?.find((c) => c.id === "usd_rate_current")?.status).toBe("pass");
  });

  it("a recurring payment pays the converted ETH every period", async () => {
    const s = withFeed();
    s.says("pay Sam $20 every week until 2027-03-01");
    const id = await card(s.port.proposeRecurringPayment({ recipient: "Sam", amountUsd: "20", every: "week", endDate: "2027-03-01" }));
    expect(periodAmount(s, id)).toBe(TWENTY_DOLLARS_WEI);
    expect(s.automations.get(id).details.some((d) => d.label === "Dollar amount")).toBe(true);
  });

  it("never reads dollars the user did not write as dollars", async () => {
    const s = withFeed();
    s.says("pay Rahul 20 on 2027-02-01");
    const o = await s.port.proposeScheduledPayment({ recipient: "Rahul", amountUsd: "20", date: "2027-02-01" });
    expect(o.status).toBe("needs_clarification");
  });

  it("refuses both amounts, neither, or dollars for a token", async () => {
    const s = withFeed();
    s.says("pay Rahul $20 on 2027-02-01");
    for (const args of [
      { recipient: "Rahul", amount: "0.01", amountUsd: "20", date: "2027-02-01" },
      { recipient: "Rahul", date: "2027-02-01" },
      { recipient: "Rahul", amountUsd: "20", token: "USDC", date: "2027-02-01" },
    ]) {
      expect(await s.port.proposeScheduledPayment(args)).toMatchObject({ status: "invalid", error: { code: "INVALID_ARGUMENTS" } });
    }
  });

  it("a batch payment pays a dollar item in ETH, exactly as propose_transfer does", async () => {
    const s = withFeed();
    s.provider.atomicStatus = "supported";
    s.says("pay Rahul $20 and Sam 0.2 ETH");
    const o = await s.controller.agentPort().proposeBatchPayment({ payments: [{ recipient: "Rahul", amountUsd: "20" }, { recipient: "Sam", amount: "0.2" }] });
    expect(o, JSON.stringify(o)).toMatchObject({ status: "awaiting_user_approval" });
    const reviews = (o.proposalIds ?? []).map((id) => s.controller.getReview(id));
    expect(reviews.map((r) => [r.amountWei, r.conversion?.usd])).toEqual([
      [TWENTY_DOLLARS_WEI.toString(), "20.00"],
      [(ONE_ETH / 5n).toString(), undefined],
    ]);
  });
});

describe("compute_usd_to_eth: dollars in ETH at the app's own price (the intent layer's check: v13.test.ts)", () => {
  /** The setup above with the feed at $3,000, and the agent's tools as the page runs them. */
  function withTool(feed = true) {
    const s = setup();
    if (feed) s.provider.contracts.set(ANVIL_PRICE_FEED.ethUsd.toLowerCase(), fakePriceFeed({ answer: 3000_00000000n, updatedAt: s.clock.now / 1000 - 60 }).contract);
    const registry = new AgentToolRegistry(s.controller.agentPort(), new AddressBook([{ name: "Rahul", address: RAHUL }]));
    /** The model calls the tool in the user's latest turn (t1), and the page shows the layer its result. */
    const convert = async (amountUsd: string) => {
      const args = JSON.stringify({ amountUsd });
      const out = await registry.dispatch("compute_usd_to_eth", args);
      s.intent.observeToolResult("t1", "compute_usd_to_eth", out, args);
      return out;
    };
    return { ...s, convert };
  }

  it("converts at the app's own price feed, rounded up to the next wei", async () => {
    const s = withTool();
    s.says("how much eth is $20?");
    expect(await s.convert("20")).toEqual({
      ok: true,
      result: { amountUsd: "20.00", amountEth: "0.006666666666666667", rate: "3,000.00", priceFeed: "Local test price feed", next: expect.any(String) },
    });
  });

  it("says so when there is no usable price, and converts nothing", async () => {
    const s = withTool(false);
    s.says("how much eth is $20?");
    expect(await s.convert("20")).toMatchObject({ ok: false });
  });
});
