/**
 * MCP mode (apps/mcp): a dollar amount (amountUsd) is paid in ETH at the app's own price. The live run refused every
 * one with "Dollar amounts are not converted here" although the MCP tools offered amountUsd.
 */
import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { createMcpIntentLayer } from "../../../packages/core/intent/mcp.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { ANVIL_PRICE_FEED } from "../../../packages/shared/config/price-feeds.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { fakePriceFeed } from "../../helpers/mock-price-feed.js";

const SENDER = "0x0000000000000000000000000000000000000a11";
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const PRIYA = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const ONE_ETH = 10n ** 18n;
/** $10 at 1 ETH = $3000, rounded up to the next wei. */
const TEN_DOLLARS_WEI = 3333333333333334n;

function setup(price: Partial<{ answer: bigint; updatedAt: number }> = {}) {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n * ONE_ETH } });
  const feed = fakePriceFeed({ answer: 3000_00000000n, ...price });
  provider.contracts.set(ANVIL_PRICE_FEED.ethUsd.toLowerCase(), feed.contract);
  let id = 0;
  const controller = new AccessController({
    intentLayer: createMcpIntentLayer(),
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: ONE_ETH, requireApproval: true },
    addressBook: new AddressBook([
      { name: "Rahul", address: RAHUL },
      { name: "Priya", address: PRIYA },
    ]),
    newId: () => `id-${++id}`,
    sleep: async () => undefined,
  });
  return { controller, provider };
}

describe("MCP mode: dollar amounts", () => {
  it("propose_transfer with amountUsd pays the dollars in ETH at the app's price, and the card shows the conversion", async () => {
    const { controller, provider } = setup();
    const out = await controller.proposeTransfer({ recipient: "Rahul", amountUsd: "10" });
    expect(out.status).toBe("awaiting_user_approval");
    if (out.status !== "awaiting_user_approval") return;
    expect(out.review.amountWei).toBe(TEN_DOLLARS_WEI.toString());
    expect(JSON.stringify(out.review)).toContain("$10");
    expect(out.review.checks.find((c) => c.id === "usd_rate_current")).toMatchObject({ status: "pass" });
    expect(provider.sent).toHaveLength(0);
  });

  it("check_transfer converts too, and still refuses dollars paid in a token", async () => {
    const { controller } = setup();
    expect(await controller.checkTransfer({ recipient: "Rahul", amountUsd: "10" })).toMatchObject({ status: "passed" });
    expect(await controller.checkTransfer({ recipient: "Rahul", amountUsd: "10", token: "TUSD" })).toMatchObject({
      status: "invalid",
      error: { code: "INVALID_ARGUMENTS", message: expect.stringContaining("ETH only") },
    });
  });

  it("propose_batch_payment converts each dollar payment", async () => {
    const { controller } = setup();
    const out = await controller.agentPort().proposeBatchPayment({ payments: [{ recipient: "Rahul", amountUsd: "10" }, { recipient: "Priya", amount: "0.01" }] });
    expect(JSON.stringify(out)).not.toContain("not converted here");
    expect(out).toMatchObject({ status: "awaiting_user_approval" });
  });

  it("refuses with the price's own message when the app's price is too old, never with the assistant's number", async () => {
    const { controller } = setup({ updatedAt: Math.floor(Date.now() / 1000) - 72 * 60 });
    expect(await controller.proposeTransfer({ recipient: "Rahul", amountUsd: "10" })).toMatchObject({ status: "invalid", error: { code: "PRICE_STALE" } });
  });

  it("refuses a malformed dollar amount, or one given with an ETH amount", async () => {
    const { controller } = setup();
    for (const args of [{ recipient: "Rahul", amountUsd: "-5" }, { recipient: "Rahul", amountUsd: "10", amountEth: "0.01" }]) {
      expect(await controller.proposeTransfer(args), JSON.stringify(args)).toMatchObject({ status: "invalid", error: { code: "INVALID_ARGUMENTS" } });
    }
  });
});
