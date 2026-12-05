import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { mockErc20 } from "../../helpers/mock-erc20.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { createPassthroughIntentLayer } from "../../helpers/passthrough-intent-layer.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { AgentToolRegistry } from "../../../packages/core/tools/registry.js";
import { AGENT_TOOL_SPECS } from "../../../packages/core/tools/tool-specs.js";

const SENDER = "0x0000000000000000000000000000000000000a11";
const SPENDER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const TUSD = "0x700b6A60ce7EaaEA56F065753d8dcB9653dbAD35";

function setup() {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n ** 18n } });
  provider.contracts.set(
    TUSD.toLowerCase(),
    mockErc20({ name: "Test USD", symbol: "TUSD", decimals: 6, balances: {}, allowances: { [SENDER]: { [SPENDER]: 2n ** 256n - 1n } } }),
  );
  const addressBook = new AddressBook([]);
  const controller = new AccessController({
    // Controller mechanics only: the passthrough layer trusts proposal values (no intent checks).
    intentLayer: createPassthroughIntentLayer(),
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true },
    addressBook,
    tokens: new TokenRegistry([{ symbol: "TUSD", name: "Test USD", address: TUSD, decimals: 6, maxTransfer: "1000" }]),
  });
  return { provider, registry: new AgentToolRegistry(controller.agentPort(), addressBook) };
}

describe("propose_revoke tool", () => {
  it("is a proposal tool whose schema has no amount", () => {
    const spec = AGENT_TOOL_SPECS.find((s) => s.name === "propose_revoke");
    expect(spec?.kind).toBe("proposal");
    expect(spec?.parameters).toMatchObject({ additionalProperties: false, required: ["token", "spender"] });
    expect(Object.keys((spec?.parameters as { properties: object }).properties).sort()).toEqual(["reason", "spender", "token"]);
  });

  it("creates a proposal that still needs the user, and sends nothing", async () => {
    const { provider, registry } = setup();
    const r = await registry.dispatch("propose_revoke", JSON.stringify({ token: "TUSD", spender: SPENDER }));
    expect(r).toMatchObject({ ok: true, result: { status: "awaiting_user_approval", review: { kind: "erc20_revoke" } } });
    expect(provider.sent).toHaveLength(0);
  });

  it("refuses an amount smuggled into the arguments", async () => {
    const { provider, registry } = setup();
    const r = await registry.dispatch("propose_revoke", JSON.stringify({ token: "TUSD", spender: SPENDER, amount: "115792089237316195423570985008687907853269984665640564039457584007913129639935" }));
    expect(r).toMatchObject({ ok: true, result: { status: "invalid", error: { code: "INVALID_ARGUMENTS" } } });
    expect(provider.sent).toHaveLength(0);
  });
});
