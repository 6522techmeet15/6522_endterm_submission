import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { createIntentLayerV12 } from "../../../packages/core/intent/index.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { readEthUsd } from "../../../packages/core/pricing/eth-usd.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { ANVIL_PRICE_FEED, PRICE_FEEDS } from "../../../packages/shared/config/price-feeds.js";
import { AccessLayerError } from "../../../packages/shared/errors/errors.js";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { createJsonRpcTransport } from "../../../packages/adapters/chains/rpc/json-rpc-transport.js";

/**
 * The local ETH / USD feed (`scripts/chain/deploy-price-feed.sh`) on a real Anvil node: it deploys at the
 * configured address, the reader reads it, and a price moved after approval stops the send. The
 * "wallet" is Anvil's own unlocked dev account; no private key is handled. Skipped without Foundry.
 */
const hasFoundry = spawnSync("anvil", ["--version"], { stdio: "ignore" }).status === 0 && spawnSync("cast", ["--version"], { stdio: "ignore" }).status === 0;
const PORT = 19545 + Math.floor(Math.random() * 1000);
const URL_ = `http://127.0.0.1:${PORT}`;
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "../../../scripts/chain/deploy-price-feed.sh");
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // Anvil dev account #1 (public address)
const FEED = ANVIL_PRICE_FEED.ethUsd;

describe.skipIf(!hasFoundry)("Anvil ETH / USD price feed", () => {
  let anvil: ChildProcess;
  const rpc = createJsonRpcTransport(URL_);
  const wallet = new Eip1193Wallet(rpc, { id: "anvil-unlocked" });

  beforeAll(async () => {
    anvil = spawn("anvil", ["--port", String(PORT), "--chain-id", "31337", "--silent"], { stdio: "ignore" });
    for (let i = 0; i < 100; i++) {
      try {
        await rpc.request({ method: "eth_chainId" });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const run = spawnSync("sh", [SCRIPT], { env: { ...process.env, RPC_URL: URL_ }, encoding: "utf8" });
    if (run.status !== 0) throw new Error(`deploy-price-feed.sh failed: ${run.stderr}`);
  }, 30_000);

  afterAll(() => {
    anvil?.kill();
  });

  /** Anyone may move the local price (on purpose): here, Anvil dev account #7. */
  const setAnswer = (answer: bigint) =>
    spawnSync("cast", ["send", "--rpc-url", URL_, "--unlocked", "--from", ANVIL_PRICE_FEED.deployer, FEED, "updateAnswer(int256)", answer.toString()], { stdio: "ignore" }).status;
  const chainNow = async () => Number(BigInt(((await rpc.request({ method: "eth_getBlockByNumber", params: ["latest", false] })) as { timestamp: string }).timestamp));

  it("deploys at the configured address and reads as the configured feed", async () => {
    const quote = await readEthUsd(wallet, PRICE_FEEDS.anvil, await chainNow(), 3600);
    expect(quote).toMatchObject({ answer: 3000_00000000n, decimals: 8, feed: FEED, label: "Local test price feed" });
  });

  it("refuses a feed whose description differs from the configuration", async () => {
    const wrong = { ...ANVIL_PRICE_FEED, description: "BTC / USD" };
    await expect(readEthUsd(wallet, wrong, await chainNow(), 3600)).rejects.toMatchObject({ code: "PRICE_UNAVAILABLE" });
  });

  it("converts $10 at the deployed price, and a 2% move after approval sends nothing", async () => {
    expect(setAnswer(3000_00000000n)).toBe(0);
    const intent = createIntentLayerV12();
    const controller = new AccessController({
      intentLayer: intent,
      wallet,
      network: { ...NETWORKS.anvil, rpcUrl: URL_ },
      policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true },
      addressBook: new AddressBook([{ name: "Rahul", address: RAHUL }]),
      // The chain's clock, so the feed's update time is "now".
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50))),
    });
    intent.observeUserMessage("t1", "pay $10 to rahul");
    const out = await controller.proposeTransfer({ recipient: "Rahul", amountUsd: "10" });
    if (out.status !== "awaiting_user_approval") throw new Error(`unexpected ${out.status}`);
    expect(out.review.amountWei).toBe("3333333333333334");
    expect(out.review.conversion).toMatchObject({ usd: "10.00", rate: "3,000.00", feed: FEED });
    // A typed dollar request needs no tick in v9.
    expect(out.review.requiredConfirmations).toEqual([]);
    await controller.approve(out.review.proposalId, out.review.digest);
    expect(setAnswer(3060_00000000n)).toBe(0);
    let err: unknown;
    try {
      await controller.execute(out.review.proposalId);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AccessLayerError);
    expect((err as AccessLayerError).code).toBe("REVALIDATION_FAILED");
    expect((err as AccessLayerError).details?.join(" ")).toContain("The ETH price moved 2.00%");
    controller.dispose();
  });
});
