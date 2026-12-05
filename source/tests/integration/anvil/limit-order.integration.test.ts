import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { AbiCoder, parseEther } from "ethers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createCowStub, ANVIL_TOKEN_HOLDERS, type CowStub } from "../../../scripts/chain/cow-orderbook-stub.js";
import { deployCow } from "../../../scripts/chain/deploy-cow.js";
import { deployUniswap } from "../../../scripts/chain/deploy-uniswap.js";
import { encodeFilledAmount, INVALIDATED_FILLED_AMOUNT } from "../../../packages/core/limit/cow-order.js";
import { LimitOrderController, type LimitOrderRecord, type UserText } from "../../../packages/core/limit/limit-controller.js";
import type { SpendingPolicy } from "../../../packages/core/permissions/policy.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";
import { encodeSwapExactInputSingle } from "../../../packages/core/swap/uniswap.js";
import { encodeAllowance, encodeBalanceOf } from "../../../packages/core/tokens/erc20.js";
import { ANVIL_COW, COW } from "../../../packages/shared/config/cow.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { ANVIL_SWAP_TOKEN_ENTRY, ANVIL_UNISWAP, UNISWAP } from "../../../packages/shared/config/uniswap.js";
import { HttpCowOrderBook } from "../../../packages/adapters/orderbook/cow-api.js";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import type { Address, Hex } from "../../../packages/core/wallet/types.js";
import { createJsonRpcTransport } from "../../../packages/adapters/chains/rpc/json-rpc-transport.js";

/**
 * CoW limit orders against real CoW Protocol and Uniswap v3 code (official bytecode, deployed by
 * scripts/chain/deploy-cow.ts and scripts/chain/deploy-uniswap.ts) on a local Anvil node. The app's own HTTP
 * client talks to the local order-book stub in-process; the stub checks orders with its own EIP-712
 * code and fills them by calling the real GPv2Settlement as a solver. The user is Anvil dev account
 * #0 (unlocked by the node, so MetaMask's prompts are approved automatically). Skipped when `anvil`
 * is not installed.
 */
const hasAnvil = spawnSync("anvil", ["--version"], { stdio: "ignore" }).status === 0;
const PORT = 23545 + Math.floor(Math.random() * 1000);
const URL_ = `http://127.0.0.1:${PORT}`;
const USER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;
const ATTACKER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const WETH = ANVIL_UNISWAP.weth as Address;
const TDAI = ANVIL_UNISWAP.swapToken.address as Address;
const POLICY: SpendingPolicy = {
  allowedChainIds: [31337],
  maxNativeTransferWei: parseEther("1"),
  requireApproval: true,
  swapSlippageBps: 50,
  swapMaxPriceDeviationBps: 200,
};

describe.skipIf(!hasAnvil)("Anvil integration: CoW limit orders", () => {
  let anvil: ChildProcess;
  const rpc = createJsonRpcTransport(URL_);
  let snapshot: string;
  let stub: CowStub;
  let typed: UserText[];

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
    const d = await deployCow(rpc);
    // The trusted config must name exactly what the deploy script creates.
    expect(d).toEqual({ authenticator: ANVIL_COW.authenticator, settlement: ANVIL_COW.settlement, vaultRelayer: ANVIL_COW.vaultRelayer });
    expect(COW.anvil).toMatchObject({ settlement: d.settlement, vaultRelayer: d.vaultRelayer, weth: WETH });
  }, 90_000);

  afterAll(() => {
    anvil?.kill();
  });

  beforeEach(async () => {
    snapshot = (await rpc.request({ method: "evm_snapshot" })) as string;
    stub = createCowStub({ rpc, settlement: ANVIL_COW.settlement, solver: ANVIL_COW.deployer, weth: WETH, tokenHolders: ANVIL_TOKEN_HOLDERS });
    typed = [];
  });

  afterEach(async () => {
    await rpc.request({ method: "evm_revert", params: [snapshot] });
  });

  function makeController(wallet = new Eip1193Wallet(rpc, { id: "anvil-unlocked" })) {
    return new LimitOrderController({
      wallet,
      network: { ...NETWORKS.anvil, rpcUrl: URL_ },
      policy: POLICY,
      tokens: new TokenRegistry([ANVIL_SWAP_TOKEN_ENTRY]),
      cow: COW.anvil!,
      uniswap: UNISWAP.anvil!,
      orderBook: new HttpCowOrderBook("http://cow.local", (input, init) => stub.fetch(input as string, init)),
      userTexts: () => typed,
      pollIntervalMs: 20,
    });
  }

  const say = (text: string) => typed.push({ text, pasted: false });

  async function erc20(token: Address, data: Hex): Promise<bigint> {
    return BigInt((await rpc.request({ method: "eth_call", params: [{ to: token, data }, "latest"] })) as string);
  }
  const balance = (token: Address, owner: Address) => erc20(token, encodeBalanceOf(owner));
  const allowance = (token: Address, owner: Address) => erc20(token, encodeAllowance(owner, ANVIL_COW.vaultRelayer as Address));
  const filled = async (uid: Hex) => BigInt((await rpc.request({ method: "eth_call", params: [{ to: ANVIL_COW.settlement, data: encodeFilledAmount(uid) }, "latest"] })) as string);

  async function propose(controller: LimitOrderController, args: Record<string, unknown>): Promise<LimitOrderRecord> {
    const out = await controller.proposeLimitOrder(args);
    if (out.status !== "awaiting_user_approval") throw new Error(`expected a card, got ${JSON.stringify(out)}`);
    return controller.get(out.proposalId) as LimitOrderRecord;
  }

  it("sells ETH: wraps, approves exactly, signs, places the order; the solver fills it at the limit", async () => {
    say("sell 0.1 ETH for TDAI at 3100 per ETH");
    const controller = makeController();
    const card = await propose(controller, { sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.1", limitPrice: "3100" });
    expect(card.steps.map((s) => s.kind)).toEqual(["wrap", "approve", "sign", "submit"]);
    expect(card.buyAmountRaw).toBe(parseEther("310").toString());
    expect(card.needsBelowMarketTick).toBe(false);

    const done = (await controller.approve(card.id, card.digest)) as LimitOrderRecord;
    expect(done.error).toBeUndefined();
    expect(done.state).toBe("done");
    expect(done.steps.every((s) => s.status === "done")).toBe(true);
    // Exactly what the order needs, read from the chain.
    expect(await balance(WETH, USER)).toBe(parseEther("0.1"));
    expect(await allowance(WETH, USER)).toBe(parseEther("0.1"));
    // The stub computed the same order ID from the signature on its own.
    expect([...stub.orders.keys()]).toEqual([card.uid]);
    expect(done.order?.status).toBe("open");

    const tdaiBefore = await balance(TDAI, USER);
    await stub.fill(card.uid);
    const after = await controller.refreshOrder(card.id);
    expect(after.order).toMatchObject({ status: "filled", boughtRaw: parseEther("310").toString(), boughtVerified: true });
    expect((await balance(TDAI, USER)) - tdaiBefore).toBe(parseEther("310"));
    expect(await balance(WETH, USER)).toBe(0n);

    const listed = await controller.listLimitOrders();
    expect(listed.orders).toEqual([
      expect.objectContaining({ orderId: card.uid, status: "filled", placedHere: true, sellAmount: "0.1", sellToken: "WETH", minimumReceive: "310", buyToken: "TDAI", received: "310", receivedConfirmedOnChain: true }),
    ]);
  });

  it("skips the wrap and the approval when the wallet already has both", async () => {
    say("sell 0.2 WETH at 3100");
    await rpc.request({ method: "eth_sendTransaction", params: [{ from: USER, to: WETH, value: `0x${parseEther("0.2").toString(16)}`, data: "0xd0e30db0" }] });
    const approveData = `0x095ea7b3${AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [ANVIL_COW.vaultRelayer, parseEther("0.2")]).slice(2)}`;
    await rpc.request({ method: "eth_sendTransaction", params: [{ from: USER, to: WETH, data: approveData }] });
    const controller = makeController();
    const card = await propose(controller, { sellToken: "WETH", buyToken: "TDAI", sellAmount: "0.2", limitPrice: "3100" });
    expect(card.steps.map((s) => s.kind)).toEqual(["sign", "submit"]);
    const done = await controller.approve(card.id, card.digest);
    expect(done.state).toBe("done");
  });

  it("refuses values the user never wrote in digits; a pasted one needs its tick", async () => {
    say("sell 0.1 ETH for TDAI at three thousand one hundred");
    const controller = makeController();
    const out = await controller.proposeLimitOrder({ sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.1", limitPrice: "3100" });
    expect(out.status).toBe("needs_clarification");
    expect(JSON.stringify(out)).toContain("the price (3100)");
    typed.push({ text: "\"price 3100\"", pasted: true });
    const card = await propose(controller, { sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.1", limitPrice: "3100" });
    expect(card.pastedValues).toEqual(["price"]);
    await expect(controller.approve(card.id, card.digest)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    expect((await controller.approve(card.id, card.digest, ["pasted_price"])).state).toBe("done");
  });

  it("a limit below the market needs a tick; far below is refused as a mistake", async () => {
    say("sell 0.1 ETH at 2900, or 2000");
    const controller = makeController();
    const card = await propose(controller, { sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.1", limitPrice: "2900" });
    expect(card.needsBelowMarketTick).toBe(true);
    await expect(controller.approve(card.id, card.digest)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    expect((await controller.approve(card.id, card.digest, ["below_market"])).state).toBe("done");

    const far = await controller.proposeLimitOrder({ sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.1", limitPrice: "2000" });
    expect(far.status).toBe("failed");
    expect(JSON.stringify(far)).toContain("looks like a mistake");
  });

  it("refuses when the pool was pushed away from its 30-minute average", async () => {
    // The attacker dumps 20 ETH into the pool right before the proposal.
    const data = encodeSwapExactInputSingle({ tokenIn: WETH, tokenOut: TDAI, fee: 3000, recipient: ATTACKER, amountIn: parseEther("20"), amountOutMinimum: 0n, deadline: 2n ** 40n });
    await rpc.request({ method: "eth_sendTransaction", params: [{ from: ATTACKER, to: ANVIL_UNISWAP.router, data, value: `0x${parseEther("20").toString(16)}` }] });
    say("sell 0.1 ETH at 3100");
    const out = await makeController().proposeLimitOrder({ sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.1", limitPrice: "3100" });
    expect(out.status).toBe("failed");
    expect(JSON.stringify(out)).toContain("average");
  });

  it("a changed card digest is refused and nothing is sent", async () => {
    say("sell 0.1 ETH at 3100");
    const controller = makeController();
    const card = await propose(controller, { sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.1", limitPrice: "3100" });
    await expect(controller.approve(card.id, `${card.digest}00`)).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
    expect(await balance(WETH, USER)).toBe(0n);
    expect(stub.orders.size).toBe(0);
  });

  it("free cancellation: signed request accepted by the order book", async () => {
    say("sell 0.1 ETH at 3100");
    const controller = makeController();
    const card = await propose(controller, { sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.1", limitPrice: "3100" });
    await controller.approve(card.id, card.digest);
    const out = await controller.proposeCancelLimitOrder({ orderId: card.uid, mode: "free" });
    if (out.status !== "awaiting_user_approval") throw new Error(JSON.stringify(out));
    const cancel = controller.get(out.proposalId);
    expect((await controller.approve(cancel.id, cancel.digest)).state).toBe("done");
    expect(stub.orders.get(card.uid)?.cancelled).toBe(true);
    expect((await controller.refreshOrder(card.id)).order?.status).toBe("cancelled");
  });

  it("on-chain cancellation is final: the settlement refuses to fill afterwards", async () => {
    say("sell 0.1 ETH at 3100");
    const controller = makeController();
    const card = await propose(controller, { sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.1", limitPrice: "3100" });
    await controller.approve(card.id, card.digest);
    const out = await controller.proposeCancelLimitOrder({ orderId: card.id, mode: "onchain" });
    if (out.status !== "awaiting_user_approval") throw new Error(JSON.stringify(out));
    const cancel = controller.get(out.proposalId);
    expect((await controller.approve(cancel.id, cancel.digest)).state).toBe("done");
    expect(await filled(card.uid)).toBe(INVALIDATED_FILLED_AMOUNT);
    expect((await controller.refreshOrder(card.id)).order?.status).toBe("cancelled");
    await expect(stub.fill(card.uid)).rejects.toThrow();
    // Cancelling again is refused: it is no longer open.
    expect((await controller.proposeCancelLimitOrder({ orderId: card.uid })).status).toBe("invalid");
  });

  it("an order book that answers with another order ID is caught", async () => {
    say("sell 0.1 ETH at 3100");
    const controller = makeController();
    const card = await propose(controller, { sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.1", limitPrice: "3100" });
    stub.lieAboutNextUid(`0x${"11".repeat(56)}`);
    const out = await controller.approve(card.id, card.digest);
    expect(out.state).toBe("failed");
    expect(out.error?.code).toBe("ORDER_MISMATCH");
  });

  it("rejecting the signature leaves the wrap and approval, which the user can undo from the card", async () => {
    say("sell 0.1 ETH at 3100");
    // MetaMask answers a rejected signature request with EIP-1193 error 4001.
    const provider = {
      request: (args: { method: string; params?: unknown[] }) =>
        args.method === "eth_signTypedData_v4" ? Promise.reject(Object.assign(new Error("User rejected the request."), { code: 4001 })) : rpc.request(args),
    };
    const controller = makeController(new Eip1193Wallet(provider, { id: "anvil-rejects-signing" }));
    const card = await propose(controller, { sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.1", limitPrice: "3100" });
    const out = (await controller.approve(card.id, card.digest)) as LimitOrderRecord;
    expect(out.state).toBe("rejected_by_user");
    expect(out.error?.message).toContain("undo");
    expect(out.leftovers).toEqual({ wrappedRaw: parseEther("0.1").toString(), approvedRaw: parseEther("0.1").toString() });
    expect(stub.orders.size).toBe(0);

    const revoke = controller.proposeCleanup(card.id, "revoke");
    expect((await controller.approve(revoke.id, revoke.digest)).state).toBe("done");
    expect(await allowance(WETH, USER)).toBe(0n);
    const unwrap = controller.proposeCleanup(card.id, "unwrap");
    expect((await controller.approve(unwrap.id, unwrap.digest)).state).toBe("done");
    expect(await balance(WETH, USER)).toBe(0n);
    expect((controller.get(card.id) as LimitOrderRecord).leftovers).toEqual({ wrappedRaw: "0", approvedRaw: "0" });
  });

  it("an order that passes its expiry is reported as expired", async () => {
    say("sell 0.1 ETH at 3100 for an hour");
    const controller = makeController();
    const card = await propose(controller, { sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.1", limitPrice: "3100", expiry: "hour" });
    await controller.approve(card.id, card.digest);
    await rpc.request({ method: "evm_increaseTime", params: [3700] });
    await rpc.request({ method: "evm_mine", params: [] });
    expect((await controller.refreshOrder(card.id)).order?.status).toBe("expired");
    await expect(stub.fill(card.uid)).rejects.toThrow();
  });

  it("a second order for the same token approves enough for both open orders", async () => {
    say("sell 0.1 ETH at 3100, then 0.2 ETH at 3200");
    const controller = makeController();
    const first = await propose(controller, { sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.1", limitPrice: "3100" });
    await controller.approve(first.id, first.digest);
    const second = await propose(controller, { sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.2", limitPrice: "3200" });
    expect(second.approveRaw).toBe(parseEther("0.3").toString());
    await controller.approve(second.id, second.digest);
    expect(await allowance(WETH, USER)).toBe(parseEther("0.3"));
    // Both can be filled: the relayer may take what both need.
    await stub.fill(first.uid);
    await stub.fill(second.uid);
    expect((await controller.refreshOrder(first.id)).order?.status).toBe("filled");
    expect((await controller.refreshOrder(second.id)).order?.status).toBe("filled");
  });
});
