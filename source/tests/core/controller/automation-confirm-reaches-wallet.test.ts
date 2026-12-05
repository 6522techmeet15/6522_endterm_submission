import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { WalletAutomations } from "../../../packages/core/automations/service.js";
import type { AutomationProposeOutcome } from "../../../packages/core/automations/types.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { createIntentLayerV12 } from "../../../packages/core/intent/index.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";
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
  const intent = createIntentLayerV12();
  const addressBook = new AddressBook([
    { name: "Rahul", address: RAHUL },
    { name: "Sam", address: SAM },
  ]);
  const clock = { now: Date.UTC(2026, 10, 26) };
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

/**
 * Regression: Open MetaMask on a card the model proposed must reach MetaMask. The confirm-time recheck
 * re-grounded the payment through the intent layer, which refuses the frame this very card already
 * claimed (ALREADY_PROPOSED), so every agent-proposed automation failed with REVALIDATION_FAILED.
 */
describe("Open MetaMask on an agent-proposed automation reaches MetaMask", () => {
  const cases = [
    ["recurring", "send 0.01 eth to rahul everyday until 31st december", (p: ReturnType<typeof setup>["port"]) => p.proposeRecurringPayment({ recipient: "Rahul", amount: "0.01", every: "day", endDate: "2026-12-31" })],
    ["scheduled", "send 0.01 eth to rahul on 31st december", (p: ReturnType<typeof setup>["port"]) => p.proposeScheduledPayment({ recipient: "Rahul", amount: "0.01", date: "2026-12-31" })],
  ] as const;
  for (const [name, text, propose] of cases) {
    it(name, async () => {
      const s = setup();
      s.says(text);
      const id = await card(propose(s.port));
      const methods: string[] = [];
      const request = s.provider.request.bind(s.provider);
      s.provider.request = ((a: { method: string }) => {
        methods.push(a.method);
        return request(a as never);
      }) as typeof s.provider.request;
      const ticks = (s.automations.get(id).confirmations ?? []).map((c) => c.field);
      await s.automations.confirm(id, ticks).catch((e: { code?: string }) => {
        if (e.code === "REVALIDATION_FAILED" || e.code === "CONFIRMATION_REQUIRED") throw e;
      });
      expect(methods).toContain("wallet_requestExecutionPermissions");
    });
  }
});
