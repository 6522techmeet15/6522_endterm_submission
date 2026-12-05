import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { createPassthroughIntentLayer } from "../../helpers/passthrough-intent-layer.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";

/**
 * Small local models often write a description of the user's own account ("connected account",
 * "me") into an optional address field instead of leaving it out. For these read-only lookups that
 * phrase can only mean the connected account, so it is read as "not given". Anything else that is
 * not an address or an exact contact is still refused.
 */
const SENDER = "0x0000000000000000000000000000000000000a11";

function port() {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n ** 18n } });
  const controller = new AccessController({
    intentLayer: createPassthroughIntentLayer(),
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true },
    addressBook: new AddressBook([{ name: "Rahul", address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" }]),
    tokens: new TokenRegistry([]),
  });
  return controller.agentPort();
}

describe("read tools: the user's own account named in words", () => {
  it("reads the connected account's allowances for 'connected account' and similar phrases", async () => {
    const p = port();
    for (const owner of ["connected account", "Connected Wallet", " me ", "my wallet", "my account", "my connected wallet", "self"]) {
      const r = await p.getTokenAllowances({ owner });
      expect(r.owner.toLowerCase(), owner).toBe(SENDER);
    }
  });

  it("reads the connected account's balances for the same phrases", async () => {
    const r = await port().getBalances({ address: "my connected account" });
    expect(r.owner.toLowerCase()).toBe(SENDER);
  });

  it("still refuses other words, and says to leave the field out", async () => {
    const p = port();
    for (const owner of ["Bob", "the attacker's wallet", "my friend's account", "connected account 0x1234"]) {
      await expect(p.getTokenAllowances({ owner }), owner).rejects.toMatchObject({
        code: "INVALID_ARGUMENTS",
        message: expect.stringMatching(/leave it out/i),
      });
    }
  });

  it("still resolves exact contacts and addresses", async () => {
    const r = await port().getTokenAllowances({ owner: "Rahul" });
    expect(r.owner).toBe("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
  });
});
