import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { AgentToolRegistry } from "../../../packages/core/tools/registry.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { createIntentLayerV12 } from "../../../packages/core/intent/index.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";

const gwei = (n: number) => BigInt(n) * 10n ** 9n;

function setup(feeHistory?: bigint[], feeTips?: bigint[]) {
  const provider = new MockEip1193Provider({ balances: {} });
  provider.feeHistory = feeHistory;
  provider.feeTips = feeTips;
  const controller = new AccessController({
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true },
    addressBook: new AddressBook([]),
    intentLayer: createIntentLayerV12(),
  });
  return { controller, registry: new AgentToolRegistry(controller.agentPort(), new AddressBook([])) };
}

describe("get_network_fees: advice from the network's own fee history", () => {
  it("reports a busy network with readable numbers, and keeps exact values from the model", async () => {
    const { registry, controller } = setup([...Array<bigint>(40).fill(gwei(10)), gwei(35)]);
    const out = await registry.dispatch("get_network_fees", "{}");
    expect(out).toMatchObject({ ok: true, result: { level: "very_busy", ratio: "3.5", blocks: 40 } });
    expect(JSON.stringify(out)).not.toContain("advice");
    expect((await controller.getNetworkFees()).advice?.level).toBe("very_busy");
  });

  it("reads the network's median tips through eth_feeHistory, and falls back when there are none", async () => {
    const withTips = setup([...Array<bigint>(40).fill(gwei(10)), gwei(35)], Array<bigint>(40).fill(gwei(2)));
    expect((await withTips.controller.getNetworkFees()).advice).toMatchObject({ tipSource: "network", tipWei: gwei(2) });
    const none = setup([...Array<bigint>(40).fill(gwei(10)), gwei(35)]);
    expect((await none.controller.getNetworkFees()).advice?.tipSource).toBe("default");
  });

  it("says plainly when the network does not report its fees", async () => {
    const { registry } = setup(undefined);
    expect(await registry.dispatch("get_network_fees", "{}")).toMatchObject({ ok: true, result: { level: "unknown" } });
  });
});
