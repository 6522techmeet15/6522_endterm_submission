import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { DIRECT_FORM_VERSION } from "../../../packages/core/intent/form.js";
import { createIntentLayerV12 } from "../../../packages/core/intent/index.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { createJsonRpcTransport } from "../../../packages/adapters/chains/rpc/json-rpc-transport.js";

/**
 * Direct mode (issue #22) end to end on a real local chain, with no model anywhere: nothing here
 * starts or calls the chat server. The user's form goes through the shipped intent layer's
 * controller, the user's approval, the wallet (Anvil's unlocked dev account stands in for
 * MetaMask; this code never handles a private key) and the receipt.
 * Skipped automatically when `anvil` is not installed (e.g. CI).
 */
const hasAnvil = spawnSync("anvil", ["--version"], { stdio: "ignore" }).status === 0;
const PORT = 19545 + Math.floor(Math.random() * 1000);
const URL_ = `http://127.0.0.1:${PORT}`;
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // Anvil dev account #1 (public address)
const STRANGER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"; // Anvil dev account #2, not a contact

describe.skipIf(!hasAnvil)("Direct mode on Anvil, no model", () => {
  let anvil: ChildProcess;
  const rpc = createJsonRpcTransport(URL_);

  beforeAll(async () => {
    anvil = spawn("anvil", ["--port", String(PORT), "--chain-id", "31337", "--silent"], { stdio: "ignore" });
    for (let i = 0; i < 100; i++) {
      try {
        await rpc.request({ method: "eth_chainId" });
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    throw new Error("Anvil did not start");
  }, 20_000);

  afterAll(() => {
    anvil?.kill();
  });

  function makeController() {
    return new AccessController({
      // The intent layer the app ships: it would refuse these values from a model with no chat behind them.
      intentLayer: createIntentLayerV12(),
      wallet: new Eip1193Wallet(rpc, { id: "anvil-unlocked" }),
      network: { ...NETWORKS.anvil, rpcUrl: URL_ },
      policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true },
      addressBook: new AddressBook([{ name: "Rahul", address: RAHUL }]),
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50))),
    });
  }

  const balanceOf = async (a: string) => BigInt((await rpc.request({ method: "eth_getBalance", params: [a, "latest"] })) as string);

  it("form → review → approve → wallet → confirmed, with the exact amount moved", async () => {
    const controller = makeController();
    const before = await balanceOf(RAHUL);
    const check = await controller.checkTransferFromUser({ recipient: "Rahul", asset: "ETH", amount: "0.05" });
    expect(check.status).toBe("passed");
    const out = await controller.proposeTransferFromUser({ recipient: "Rahul", asset: "ETH", amount: "0.05" });
    expect(out.status).toBe("awaiting_user_approval");
    if (out.status !== "awaiting_user_approval") return;
    expect(out.review.intentLayerVersion).toBe(DIRECT_FORM_VERSION);
    await controller.approve(out.review.proposalId, out.review.digest);
    expect((await controller.execute(out.review.proposalId)).state).toBe("submitted");
    const final = await controller.trackReceipt(out.review.proposalId, { timeoutMs: 10_000 });
    expect(final.state).toBe("confirmed");
    expect(await balanceOf(RAHUL)).toBe(before + 50_000_000_000_000_000n);
    controller.dispose();
  });

  it("a first payment to a typed address is marked on its card and goes through at once", async () => {
    const controller = makeController();
    const out = await controller.proposeTransferFromUser({ recipient: STRANGER, asset: "ETH", amount: "0.01" });
    expect(out.status).toBe("awaiting_user_approval");
    if (out.status !== "awaiting_user_approval") return;
    expect(out.review.firstTimeRecipient).toBe(true);
    await controller.approve(out.review.proposalId, out.review.digest);
    await controller.execute(out.review.proposalId);
    expect((await controller.trackReceipt(out.review.proposalId, { timeoutMs: 10_000 })).state).toBe("confirmed");
    controller.dispose();
  });

  it("over the limit is rejected by the checks and nothing is sent", async () => {
    const controller = makeController();
    const before = await balanceOf(RAHUL);
    const out = await controller.proposeTransferFromUser({ recipient: "Rahul", asset: "ETH", amount: "2" });
    expect(out.status).toBe("rejected_by_checks");
    expect(await balanceOf(RAHUL)).toBe(before);
    controller.dispose();
  });

  it("the same values from the model, with no chat message behind them, are not proposed", async () => {
    const controller = makeController();
    const out = await controller.agentPort().proposeTransfer({ recipient: STRANGER, amountEth: "0.01" });
    expect(out.status).not.toBe("awaiting_user_approval");
    controller.dispose();
  });
});
