import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { createJsonRpcTransport } from "../../../packages/adapters/chains/rpc/json-rpc-transport.js";
import { createPassthroughIntentLayer } from "../../helpers/passthrough-intent-layer.js";

/**
 * Runs the full controller flow against a real local Anvil node. The "wallet" is Anvil's own
 * unlocked dev account via `eth_sendTransaction`; this code never handles a private key.
 * Skipped automatically when `anvil` is not installed (e.g. CI).
 */
const hasAnvil = spawnSync("anvil", ["--version"], { stdio: "ignore" }).status === 0;
const PORT = 18545 + Math.floor(Math.random() * 1000);
const URL_ = `http://127.0.0.1:${PORT}`;
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // Anvil dev account #1 (public address)
const REVERTER = "0x00000000000000000000000000000000000000fe";
const REVERT_CODE = "0x60006000fd"; // PUSH1 0 PUSH1 0 REVERT

describe.skipIf(!hasAnvil)("Anvil integration", () => {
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
    const wallet = new Eip1193Wallet(rpc, { id: "anvil-unlocked" });
    return new AccessController({
      // Controller mechanics only: the passthrough layer trusts proposal values (no intent checks).
      intentLayer: createPassthroughIntentLayer(),
      wallet,
      network: { ...NETWORKS.anvil, rpcUrl: URL_ },
      policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true },
      addressBook: new AddressBook([
        { name: "Rahul", address: RAHUL },
        { name: "Reverter", address: REVERTER },
      ]),
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50))),
    });
  }

  const balanceOf = async (a: string) => BigInt((await rpc.request({ method: "eth_getBalance", params: [a, "latest"] })) as string);

  it("propose → approve → execute → confirmed receipt, with the exact amount moved", async () => {
    const controller = makeController();
    const before = await balanceOf(RAHUL);
    const out = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.05" });
    expect(out.status).toBe("awaiting_user_approval");
    if (out.status !== "awaiting_user_approval") return;
    expect(out.review.estimatedFeeWei).toBeDefined();
    await controller.approve(out.review.proposalId, out.review.digest);
    const submitted = await controller.execute(out.review.proposalId);
    expect(submitted.state).toBe("submitted");
    expect(submitted.warnings).toEqual([]);
    const final = await controller.trackReceipt(out.review.proposalId, { timeoutMs: 10_000 });
    expect(final.state).toBe("confirmed");
    expect(await balanceOf(RAHUL)).toBe(before + 50_000_000_000_000_000n);
    controller.dispose();
  });

  it("rejects a transfer whose simulation fails (recipient code reverts)", async () => {
    await rpc.request({ method: "anvil_setCode", params: [REVERTER, REVERT_CODE] });
    const controller = makeController();
    const out = await controller.proposeTransfer({ recipient: "Reverter", amountEth: "0.01" });
    expect(out.status).toBe("rejected_by_checks");
    if (out.status === "rejected_by_checks") expect(out.review.checks.find((c) => c.id === "gas_estimate")?.status).toBe("fail");
    await rpc.request({ method: "anvil_setCode", params: [REVERTER, "0x"] });
    controller.dispose();
  });

  it("reports an on-chain revert as reverted, not success", async () => {
    await rpc.request({ method: "anvil_setCode", params: [REVERTER, "0x"] });
    const controller = makeController();
    const out = await controller.proposeTransfer({ recipient: "Reverter", amountEth: "0.01" });
    if (out.status !== "awaiting_user_approval") throw new Error(`unexpected ${out.status}`);
    await controller.approve(out.review.proposalId, out.review.digest);
    await rpc.request({ method: "evm_setAutomine", params: [false] });
    try {
      const submitted = await controller.execute(out.review.proposalId);
      expect(submitted.state).toBe("submitted");
      // State changes between submission and inclusion: the recipient now reverts.
      await rpc.request({ method: "anvil_setCode", params: [REVERTER, REVERT_CODE] });
      await rpc.request({ method: "evm_mine" });
      const final = await controller.trackReceipt(out.review.proposalId, { timeoutMs: 10_000 });
      expect(final.state).toBe("reverted");
    } finally {
      await rpc.request({ method: "evm_setAutomine", params: [true] });
      await rpc.request({ method: "anvil_setCode", params: [REVERTER, "0x"] });
      controller.dispose();
    }
  });

  it("blocks execution when policy-relevant chain state changes after approval (balance drained)", async () => {
    const controller = makeController();
    const out = await controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.05" });
    if (out.status !== "awaiting_user_approval") throw new Error(`unexpected ${out.status}`);
    await controller.approve(out.review.proposalId, out.review.digest);
    const sender = out.review.sender;
    const original = (await rpc.request({ method: "eth_getBalance", params: [sender, "latest"] })) as string;
    await rpc.request({ method: "anvil_setBalance", params: [sender, "0x1"] });
    try {
      await expect(controller.execute(out.review.proposalId)).rejects.toMatchObject({ code: "REVALIDATION_FAILED" });
    } finally {
      await rpc.request({ method: "anvil_setBalance", params: [sender, original] });
      controller.dispose();
    }
  });
});
