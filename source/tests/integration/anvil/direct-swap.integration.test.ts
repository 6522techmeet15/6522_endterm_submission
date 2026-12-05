import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { AbiCoder, parseEther } from "ethers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deployUniswap } from "../../../scripts/chain/deploy-uniswap.js";
import { AccessController, type CheckOutcome } from "../../../packages/core/controller/access-controller.js";
import { DIRECT_FORM_VERSION, swapFormToArgs, type UserSwapForm } from "../../../packages/core/intent/form.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import type { SpendingPolicy } from "../../../packages/core/permissions/policy.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { ANVIL_SWAP_TOKEN_ENTRY, ANVIL_UNISWAP, UNISWAP } from "../../../packages/shared/config/uniswap.js";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { createJsonRpcTransport } from "../../../packages/adapters/chains/rpc/json-rpc-transport.js";
import { createPassthroughIntentLayer } from "../../helpers/passthrough-intent-layer.js";

/**
 * Direct mode swaps (issue #22) against the official Uniswap v3 contracts on a local Anvil node, with
 * no model anywhere. The user is Anvil dev account #0 (the node's unlocked account; no private key
 * is handled here). Each test starts from the same chain state. Skipped when `anvil` is missing.
 */
const hasAnvil = spawnSync("anvil", ["--version"], { stdio: "ignore" }).status === 0;
const PORT = 23545 + Math.floor(Math.random() * 1000);
const URL_ = `http://127.0.0.1:${PORT}`;
const USER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const TDAI = ANVIL_UNISWAP.swapToken.address;
const POLICY: SpendingPolicy = {
  allowedChainIds: [31337],
  maxNativeTransferWei: parseEther("1"),
  requireApproval: true,
  swapSlippageBps: 50,
  swapMaxPriceDeviationBps: 200,
};

describe.skipIf(!hasAnvil)("Direct mode swaps on Anvil with real Uniswap, no model", () => {
  let anvil: ChildProcess;
  const rpc = createJsonRpcTransport(URL_);
  let snapshot: string;

  beforeAll(async () => {
    anvil = spawn("anvil", ["--port", String(PORT), "--chain-id", "31337", "--silent"], { stdio: "ignore" });
    let ready = false;
    for (let i = 0; i < 300 && !ready; i++) {
      try {
        await rpc.request({ method: "eth_chainId" });
        ready = true;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (!ready) throw new Error(`anvil did not start on port ${PORT} within 30 s`);
    await deployUniswap(rpc);
  }, 60_000);

  afterAll(() => {
    anvil?.kill();
  });

  beforeEach(async () => {
    snapshot = (await rpc.request({ method: "evm_snapshot" })) as string;
  });

  afterEach(async () => {
    await rpc.request({ method: "evm_revert", params: [snapshot] });
  });

  function makeController(now?: () => number) {
    return new AccessController({
      wallet: new Eip1193Wallet(rpc, { id: "anvil-unlocked" }),
      network: { ...NETWORKS.anvil, rpcUrl: URL_ },
      policy: POLICY,
      addressBook: new AddressBook([]),
      // The parity tests compare the quote, checks and transaction of the model's path and the form's; whether the
      // user asked for the model's swap is the intent layer's job (tests/core/intent/layer/swap.test.ts, #359).
      intentLayer: createPassthroughIntentLayer(),
      tokens: new TokenRegistry([ANVIL_SWAP_TOKEN_ENTRY]),
      uniswap: UNISWAP.anvil!,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50))),
      ...(now ? { now } : {}),
    });
  }

  async function tdaiBalance(owner: string): Promise<bigint> {
    const data = `0x70a08231${AbiCoder.defaultAbiCoder().encode(["address"], [owner]).slice(2)}`;
    return BigInt((await rpc.request({ method: "eth_call", params: [{ to: TDAI, data }, "latest"] })) as string);
  }

  /** Everything a check decides, so the two paths can be compared exactly. */
  const decided = (out: CheckOutcome) =>
    out.status === "passed" || out.status === "failed"
      ? { status: out.status, checks: out.checks.map((c) => `${c.id}:${c.status}`), to: out.preview.to, value: out.preview.valueWei, data: out.preview.data, swap: out.preview.swap, approval: out.preview.approval }
      : out;

  it.each<[string, UserSwapForm]>([
    ["exact input, ETH to TDAI", { pay: "ETH", receive: "TDAI", amount: "0.1", side: "pay" }],
    ["exact output, ETH to exactly 100 TDAI", { pay: "ETH", receive: "TDAI", amount: "100", side: "receive" }],
    ["paying with a token the user does not hold", { pay: "TDAI", receive: "ETH", amount: "50", side: "pay" }],
  ])("parity with the model's swap: %s (same quote, checks and transaction)", async (_name, form) => {
    const fixed = Date.now();
    const controller = makeController(() => fixed);
    const viaAgent = await controller.checkSwap(swapFormToArgs(form));
    const viaForm = await controller.checkSwapFromUser(form);
    expect(decided(viaForm)).toEqual(decided(viaAgent));
    controller.dispose();
  });

  it("ETH to TDAI from the form: proposal → approve → wallet → confirmed, at least the minimum received", async () => {
    const controller = makeController();
    const before = await tdaiBalance(USER);
    const out = await controller.proposeSwapFromUser({ pay: "ETH", receive: "TDAI", amount: "0.1", side: "pay" });
    expect(out.status).toBe("awaiting_user_approval");
    if (out.status !== "awaiting_user_approval") return;
    expect(out.review.intentLayerVersion).toBe(DIRECT_FORM_VERSION);
    const swap = out.review.swap;
    if (swap?.mode !== "exact_input") throw new Error("expected an exact-input swap");
    expect(swap.recipient.toLowerCase()).toBe(USER.toLowerCase()); // the app, not the form, sets this
    await controller.approve(out.review.proposalId, out.review.digest);
    await controller.execute(out.review.proposalId);
    const final = await controller.trackReceipt(out.review.proposalId, { timeoutMs: 10_000 });
    expect(final.state).toBe("confirmed");
    expect((await tdaiBalance(USER)) - before >= BigInt(swap.minAmountOutRaw)).toBe(true);
    controller.dispose();
  });

  it("TDAI to ETH from the form: first the exact permission for Uniswap, then the swap", async () => {
    const controller = makeController();
    // Get some TDAI first, through the form.
    const buy = await controller.proposeSwapFromUser({ pay: "ETH", receive: "TDAI", amount: "0.1", side: "pay" });
    if (buy.status !== "awaiting_user_approval") throw new Error(JSON.stringify(buy));
    await controller.approve(buy.review.proposalId, buy.review.digest);
    await controller.execute(buy.review.proposalId);
    expect((await controller.trackReceipt(buy.review.proposalId, { timeoutMs: 10_000 })).state).toBe("confirmed");

    const form: UserSwapForm = { pay: "TDAI", receive: "ETH", amount: "50", side: "pay" };
    const permission = await controller.proposeSwapFromUser(form);
    if (permission.status !== "awaiting_user_approval") throw new Error(JSON.stringify(permission));
    expect(permission.review.approval?.amount).toBe("50.0");
    expect(permission.review.approval?.spender.toLowerCase()).toBe(ANVIL_UNISWAP.router.toLowerCase());
    expect(permission.review.intentLayerVersion).toBe(DIRECT_FORM_VERSION);
    await controller.approve(permission.review.proposalId, permission.review.digest);
    await controller.execute(permission.review.proposalId);
    expect((await controller.trackReceipt(permission.review.proposalId, { timeoutMs: 10_000 })).state).toBe("confirmed");

    const sell = await controller.proposeSwapFromUser(form);
    if (sell.status !== "awaiting_user_approval") throw new Error(JSON.stringify(sell));
    expect(sell.review.approval).toBeUndefined();
    expect(sell.review.swap?.mode).toBe("exact_input");
    await controller.approve(sell.review.proposalId, sell.review.digest);
    await controller.execute(sell.review.proposalId);
    expect((await controller.trackReceipt(sell.review.proposalId, { timeoutMs: 10_000 })).state).toBe("confirmed");
    controller.dispose();
  }, 30_000);
});
