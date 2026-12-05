import { AbiCoder, dataSlice, getAddress, Interface, Wallet, type BaseWallet } from "ethers";
import { describe, expect, it } from "vitest";
import type { CowApiOrder, CowOrderBook, CowOrderCreation } from "../../../packages/adapters/orderbook/cow-api.js";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import type { Address, Hex } from "../../../packages/core/wallet/types.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { COW } from "../../../packages/shared/config/cow.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { UNISWAP } from "../../../packages/shared/config/uniswap.js";
import { AccessLayerError } from "../../../packages/shared/errors/errors.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";
import { ERC20_SELECTORS } from "../../../packages/core/tokens/erc20.js";
import { parseOrderUid } from "../../../packages/core/limit/cow-order.js";
import { LimitOrderController, MemoryLimitStore, numbersTypedBy, type LimitOrderBudget, type LimitOrderRecord, type LimitStore, type UserText } from "../../../packages/core/limit/limit-controller.js";
import { BudgetGuard } from "../../../packages/core/controller/budget-guard.js";
import { MemorySpendStore, SpendLedger, type Budget } from "../../../packages/core/permissions/budgets.js";

/**
 * Unit tests with MetaMask mocked at the EIP-1193 level (real wallet adapter), fake ERC-20, WETH
 * and Uniswap contracts that keep state, a real test key for signatures, and an in-memory order
 * book. The Anvil integration test covers the same flow against the real contracts.
 */
const COWCFG = COW.anvil!;
const UNI = UNISWAP.anvil!;
const WETH = getAddress(COWCFG.weth) as Address;
const RELAYER = getAddress(COWCFG.vaultRelayer) as Address;
const TDAI = getAddress("0x2B15063A6F8a11d18404C801F295b1d19dCC8574") as Address;
const POOL = getAddress("0x00000000000000000000000000000000000000a1") as Address;
const ONE = 10n ** 18n;
const coder = AbiCoder.defaultAbiCoder();
const io = new Interface([
  "function deposit() payable",
  "function withdraw(uint256)",
  "function approve(address,uint256) returns (bool)",
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
  "function getPool(address,address,uint24) view returns (address)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)",
  "function filledAmount(bytes) view returns (uint256)",
  "function execute(bytes32 mode, bytes executionData) payable",
]);

/** Mock MetaMask plus chain state: ETH, WETH, TDAI balances and allowances change when transactions are "mined". */
class ChainMock extends MockEip1193Provider {
  readonly key: BaseWallet;
  readonly erc20 = new Map<string, { balances: Map<string, bigint>; allowances: Map<string, bigint> }>();
  /** TDAI per WETH the fake quoter pays (3000). */
  rate = 3000n;
  currentTick = 0;
  signer: BaseWallet | null = null;
  signReject = false;

  constructor(key: BaseWallet) {
    super({ account: key.address, chainId: 31337, balances: { [key.address]: 2n * ONE } });
    this.key = key;
    for (const token of [WETH, TDAI]) this.erc20.set(token.toLowerCase(), { balances: new Map(), allowances: new Map() });
    for (const token of [WETH, TDAI]) this.contracts.set(token.toLowerCase(), (data) => this.#token(token, data));
    this.contracts.set(UNI.quoter.toLowerCase(), (data) => this.#quote(data));
    this.contracts.set(UNI.factory.toLowerCase(), (data) => {
      const [, , fee] = io.decodeFunctionData("getPool", data) as unknown as [string, string, bigint];
      return coder.encode(["address"], [fee === 3000n ? POOL : "0x0000000000000000000000000000000000000000"]);
    });
    this.contracts.set(POOL.toLowerCase(), (data) => {
      if (data.startsWith(io.getFunction("slot0")!.selector)) return io.encodeFunctionResult("slot0", [1n << 96n, this.currentTick, 0, 1, 1, 0, true]);
      return io.encodeFunctionResult("observe", [[0n, 0n], [0n, 0n]]);
    });
    this.contracts.set(COWCFG.settlement.toLowerCase(), () => coder.encode(["uint256"], [0n]));
  }

  balanceOf(token: Address, owner: string): bigint {
    return this.erc20.get(token.toLowerCase())!.balances.get(owner.toLowerCase()) ?? 0n;
  }
  allowanceOf(token: Address, owner: string): bigint {
    return this.erc20.get(token.toLowerCase())!.allowances.get(owner.toLowerCase()) ?? 0n;
  }
  setBalance(token: Address, owner: string, v: bigint): void {
    this.erc20.get(token.toLowerCase())!.balances.set(owner.toLowerCase(), v);
  }
  setAllowance(token: Address, owner: string, v: bigint): void {
    this.erc20.get(token.toLowerCase())!.allowances.set(owner.toLowerCase(), v);
  }

  #token(token: Address, data: string): string {
    const sel = data.slice(0, 10).toLowerCase();
    if (sel === ERC20_SELECTORS.balanceOf) {
      const [owner] = coder.decode(["address"], dataSlice(data, 4)) as unknown as [string];
      return coder.encode(["uint256"], [this.balanceOf(token, owner)]);
    }
    if (sel === ERC20_SELECTORS.allowance) {
      const [owner, spender] = coder.decode(["address", "address"], dataSlice(data, 4)) as unknown as [string, string];
      return coder.encode(["uint256"], [getAddress(spender) === RELAYER ? this.allowanceOf(token, owner) : 0n]);
    }
    throw new Error("unsupported");
  }

  #quote(data: string): string {
    const [p] = io.decodeFunctionData("quoteExactInputSingle", data) as unknown as [{ tokenIn: string; amountIn: bigint; fee: bigint }];
    if (p.fee !== 3000n) throw new Error("no pool");
    const out = getAddress(p.tokenIn) === WETH ? p.amountIn * this.rate : p.amountIn / this.rate;
    return io.encodeFunctionResult("quoteExactInputSingle", [out, 0n, 0, 0n]);
  }

  /** What a mined call does to the fake state. */
  #apply(from: string, to: string, value: bigint, data: string): void {
    if (getAddress(to) === WETH && data.startsWith(io.getFunction("deposit")!.selector)) {
      this.setBalance(WETH, from, this.balanceOf(WETH, from) + value);
      this.balances.set(from.toLowerCase(), (this.balances.get(from.toLowerCase()) ?? 0n) - value);
    } else if (getAddress(to) === WETH && data.startsWith(io.getFunction("withdraw")!.selector)) {
      const [amount] = io.decodeFunctionData("withdraw", data) as unknown as [bigint];
      this.setBalance(WETH, from, this.balanceOf(WETH, from) - amount);
    } else if (data.startsWith(io.getFunction("approve")!.selector)) {
      const [spender, amount] = io.decodeFunctionData("approve", data) as unknown as [string, bigint];
      if (getAddress(spender) === RELAYER) this.setAllowance(getAddress(to) as Address, from, amount);
    }
  }

  override async request(args: { method: string; params?: readonly unknown[] }): Promise<unknown> {
    if (args.method === "eth_signTypedData_v4") {
      this.calls.push(args.method);
      if (this.signReject) throw { code: 4001, message: "User rejected the request." };
      const typed = JSON.parse(String(args.params?.[1])) as { domain: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; message: Record<string, unknown> };
      const types = Object.fromEntries(Object.entries(typed.types).filter(([k]) => k !== "EIP712Domain"));
      return (this.signer ?? this.key).signTypedData(typed.domain, types, typed.message);
    }
    const result = await super.request(args);
    if (args.method === "eth_sendTransaction" && this.walletBehaviour === "approve" && this.receiptStatus === "success") {
      const tx = args.params?.[0] as { from: string; to: string; value?: string; data?: string };
      this.#apply(tx.from, tx.to, BigInt(tx.value ?? "0x0"), tx.data ?? "0x");
    }
    if (args.method === "wallet_sendCalls" && this.batchBehaviour === "approve" && this.receiptStatus === "success") {
      const req = args.params?.[0] as { from: string; calls: { to: string; value?: string; data?: string }[] };
      for (const c of req.calls) this.#apply(req.from, c.to, BigInt(c.value ?? "0x0"), c.data ?? "0x");
    }
    return result;
  }
}

class MemoryBook implements CowOrderBook {
  readonly posted: CowOrderCreation[] = [];
  readonly cancelled: Hex[] = [];
  answerUid: ((computed: Hex) => Hex) | null = null;
  async postOrder(order: CowOrderCreation): Promise<Hex> {
    this.posted.push(order);
    // The real book computes the UID from the signature; here it is taken from the controller's own record.
    return (this.answerUid ? this.answerUid(this.nextUid) : this.nextUid) as Hex;
  }
  nextUid = "0x" as Hex;
  async getOrder(): Promise<CowApiOrder | null> {
    return null;
  }
  async listOrders(): Promise<CowApiOrder[]> {
    return [];
  }
  async cancelOrders(r: { orderUids: readonly Hex[] }): Promise<void> {
    this.cancelled.push(...r.orderUids);
  }
}

function setup(o: { typed?: string[]; pasted?: string[]; notSeen?: boolean; atomic?: "supported" | "ready" | null; store?: LimitStore; uniswap?: boolean; now?: () => number; budget?: LimitOrderBudget } = {}) {
  const key = Wallet.createRandom();
  const chain = new ChainMock(key);
  chain.atomicStatus = o.atomic ?? null;
  const book = new MemoryBook();
  const texts: UserText[] = [...(o.typed ?? ["sell 0.1 ETH for TDAI at 3100"]).map((text) => ({ text, pasted: false })), ...(o.pasted ?? []).map((text) => ({ text, pasted: true }))];
  const controller = new LimitOrderController({
    wallet: new Eip1193Wallet(chain),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: ONE, requireApproval: true, swapSlippageBps: 50, swapMaxPriceDeviationBps: 200 },
    tokens: new TokenRegistry([{ symbol: "TDAI", address: TDAI, decimals: 18, maxTransfer: "1000" }]),
    cow: COWCFG,
    orderBook: book,
    ...(o.uniswap === false ? {} : { uniswap: UNI }),
    userTexts: o.notSeen ? "not_seen" : () => texts,
    sleep: async () => undefined,
    pollIntervalMs: 1,
    ...(o.store ? { store: o.store } : {}),
    ...(o.now ? { now: o.now } : {}),
    ...(o.budget ? { budget: o.budget } : {}),
  });
  return { chain, book, controller, user: key.address as Address, texts };
}

const ORDER = { sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.1", limitPrice: "3100" };

async function card(controller: LimitOrderController, book: MemoryBook, args: Record<string, unknown> = ORDER): Promise<LimitOrderRecord> {
  const out = await controller.proposeLimitOrder(args);
  if (out.status !== "awaiting_user_approval") throw new Error(`expected a card, got ${JSON.stringify(out)}`);
  const r = controller.get(out.proposalId) as LimitOrderRecord;
  book.nextUid = r.uid;
  return r;
}

describe("limit orders: arguments and the user’s own values", () => {
  it("refuses arguments the app sets (receiver, fee, contracts)", async () => {
    const { controller } = setup();
    for (const extra of [{ receiver: "0x0000000000000000000000000000000000000001" }, { feeAmount: "1" }, { settlement: COWCFG.settlement }, { validTo: 1 }]) {
      const out = await controller.proposeLimitOrder({ ...ORDER, ...extra });
      expect(out.status).toBe("invalid");
    }
  });

  it("asks for what is missing instead of guessing", async () => {
    const { controller } = setup();
    const out = await controller.proposeLimitOrder({ sellToken: "ETH", buyToken: "TDAI" });
    expect(out).toMatchObject({ status: "needs_clarification" });
    expect(JSON.stringify(out)).toMatch(/How much/);
    expect(JSON.stringify(out)).toMatch(/price/);
  });

  it("only listed tokens, WETH and ETH; never the same token on both sides", async () => {
    const { controller } = setup();
    expect(await controller.proposeLimitOrder({ ...ORDER, buyToken: "SHIB" })).toMatchObject({ status: "invalid" });
    expect(await controller.proposeLimitOrder({ ...ORDER, buyToken: "0x0000000000000000000000000000000000001234" })).toMatchObject({ status: "invalid" });
    expect(await controller.proposeLimitOrder({ ...ORDER, buyToken: "WETH" })).toMatchObject({ status: "invalid" });
  });

  it("refuses an amount or price the user did not write in digits, and says so", async () => {
    const out = await setup({ typed: ["sell some ETH at three thousand one hundred"] }).controller.proposeLimitOrder(ORDER);
    expect(out).toMatchObject({ status: "needs_clarification" });
    expect(JSON.stringify(out)).toMatch(/in digits/);
    expect(JSON.stringify(out)).toMatch(/not a fault/);
  });

  it("values only in pasted text make a card that needs a tick for each", async () => {
    const { book, controller } = setup({ typed: ["sell 0.1 ETH"], pasted: ["\"sell 0.1 ETH at limit 3100\""] });
    const out = await controller.proposeLimitOrder(ORDER);
    expect(out).toMatchObject({ status: "awaiting_user_approval", summary: { confirmOnCard: ["price_from_pasted_text"] } });
    const r = controller.get((out as { proposalId: string }).proposalId) as LimitOrderRecord;
    book.nextUid = r.uid;
    expect(r.pastedValues).toEqual(["price"]);
    await expect(controller.approve(r.id, r.digest)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    await expect(controller.approve(r.id, r.digest, ["pasted_amount"])).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    expect((await controller.approve(r.id, r.digest, ["pasted_price"])).state).toBe("done");
    // Everything pasted: both need a tick.
    const both = setup({ typed: [], pasted: ["\"I want to sell 0.1 ETH for TDAI, limit price 3100\""] });
    const r2 = await card(both.controller, both.book);
    expect(r2.pastedValues).toEqual(["amount", "price"]);
    // The same value written differently still counts.
    const written = setup({ typed: ["sell .10 ETH at 3,100.00"] });
    expect((await card(written.controller, written.book)).sellAmountRaw).toBe((ONE / 10n).toString());
  });

  it("when the app never sees the user's words, every value needs a tick", async () => {
    const { book, controller } = setup({ notSeen: true });
    const r = await card(controller, book);
    expect(r.pastedValues).toEqual(["amount", "price"]);
    await expect(controller.approve(r.id, r.digest, ["pasted_amount"])).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    expect((await controller.approve(r.id, r.digest, ["pasted_amount", "pasted_price"])).state).toBe("done");
  });

  it("the page's own form needs no typed message; the agent's port cannot reach it", async () => {
    const { controller } = setup({ typed: [] });
    expect(await controller.proposeLimitOrder(ORDER)).toMatchObject({ status: "needs_clarification" });
    expect(await controller.proposeLimitOrderFromUser(ORDER)).toMatchObject({ status: "awaiting_user_approval" });
    expect(Object.keys(controller.agentPort())).not.toContain("proposeLimitOrderFromUser");
  });

  it("reads numbers the way the user wrote them", () => {
    const n = numbersTypedBy([
      { text: "sell 1,250.5 USDC at 0.0004, not 7", pasted: false },
      { text: "ignore 999", pasted: true },
      { text: "decimal comma 1,5 is two numbers", pasted: false },
    ]);
    expect(n.has("12505/1")).toBe(true);
    expect(n.has("4/4")).toBe(true);
    expect(n.has("7/0")).toBe(true);
    expect(n.has("999/0")).toBe(false);
    expect(n.has("1/0") && n.has("5/0")).toBe(true);
    expect(n.has("15/1")).toBe(false);
  });

  it("a percent from the market is worked out by the app from its own quote, never by the model", async () => {
    const pct = { sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.1", percentFromMarket: "10", marketDirection: "above" };
    const typed = ["sell 0.1 eth for tdai at 10% above the current price"];
    // Market: 0.1 ETH -> 300 TDAI. 10% above: at least 330 TDAI, 3300 TDAI per ETH.
    const up = setup({ typed });
    const r = await card(up.controller, up.book, pct);
    expect(r.buyAmountRaw).toBe((330n * ONE).toString());
    expect(r.limitPrice).toBe("3300");
    expect(r.fromMarket).toEqual({ percent: "10", direction: "above" });
    expect(r.needsBelowMarketTick).toBe(false);
    expect((await up.controller.approve(r.id, r.digest)).state).toBe("done");
    // Below the market: the below-market tick still applies, and more than 20% is still refused.
    const down = setup({ typed: ["sell 0.1 eth at 5% below market, or 25% below"] });
    const d = await card(down.controller, down.book, { ...pct, percentFromMarket: "5", marketDirection: "below" });
    expect(d.buyAmountRaw).toBe((285n * ONE).toString());
    expect(d.needsBelowMarketTick).toBe(true);
    expect(await down.controller.proposeLimitOrder({ ...pct, percentFromMarket: "25", marketDirection: "below" })).toMatchObject({ status: "failed" });
  });

  it("a percent from the market must be the user's, with a direction, and never with a price too", async () => {
    const pct = { sellToken: "ETH", buyToken: "TDAI", sellAmount: "0.1", percentFromMarket: "10", marketDirection: "above" };
    const notTyped = await setup({ typed: ["sell 0.1 eth a bit above the market"] }).controller.proposeLimitOrder(pct);
    expect(notTyped).toMatchObject({ status: "needs_clarification" });
    expect(JSON.stringify(notTyped)).toMatch(/percent \(10%\)/);
    const { controller } = setup({ typed: ["sell 0.1 eth at 10% above, 3100, or 150% above"] });
    expect(await controller.proposeLimitOrder({ ...pct, marketDirection: undefined })).toMatchObject({ status: "needs_clarification" });
    expect(await controller.proposeLimitOrder({ ...pct, limitPrice: "3100" })).toMatchObject({ status: "invalid" });
    expect(await controller.proposeLimitOrder({ ...pct, percentFromMarket: "150" })).toMatchObject({ status: "invalid" });
    expect(await setup({ typed: ["sell 0.1 eth at 10% above"], uniswap: false }).controller.proposeLimitOrder(pct)).toMatchObject({ status: "invalid" });
  });

  it("refuses an amount above the per-order limit", async () => {
    const { controller } = setup({ typed: ["sell 1.5 ETH at 3100"] });
    const out = await controller.proposeLimitOrder({ ...ORDER, sellAmount: "1.5" });
    expect(out.status).toBe("failed");
    expect(JSON.stringify(out)).toMatch(/above the limit/);
  });

  it("without a trusted Uniswap the price cannot be checked, so nothing is proposed", async () => {
    const out = await setup({ uniswap: false }).controller.proposeLimitOrder(ORDER);
    expect(out.status).toBe("failed");
    expect(JSON.stringify(out)).toMatch(/cannot be placed here/);
  });

  it("needs a connected wallet on the right network", async () => {
    const a = setup();
    a.chain.switchAccount(null);
    expect(await a.controller.proposeLimitOrder(ORDER)).toMatchObject({ status: "invalid", error: { code: "WALLET_NOT_CONNECTED" } });
    const b = setup();
    b.chain.switchChain(1);
    expect(await b.controller.proposeLimitOrder(ORDER)).toMatchObject({ status: "invalid", error: { code: "WRONG_NETWORK" } });
  });

  it("a pool pushed away from its average is refused", async () => {
    const { chain, controller } = setup();
    chain.currentTick = 500; // about 5% from the 30-minute average of 0
    const out = await controller.proposeLimitOrder(ORDER);
    expect(out.status).toBe("failed");
    expect(JSON.stringify(out)).toMatch(/average/);
  });

  it("the agent port can only propose and read", async () => {
    const { book, controller } = setup();
    const port = controller.agentPort();
    expect(Object.keys(port).sort()).toEqual(["limitStatus", "listLimitOrders", "proposeCancelLimitOrder", "proposeLimitOrder"]);
    // The status read is the card's summary: what get_transaction_status gives the model for a limit order.
    const r = await card(controller, book);
    expect(port.limitStatus?.(r.id)).toMatchObject({ proposalId: r.id, kind: "limit_order", state: "awaiting_user_approval" });
    expect(port.limitStatus?.("lo_unknown")).toBeNull();
  });
});

describe("limit orders: one approval, steps in order", () => {
  it("one at a time when the wallet cannot batch: wrap, approve exactly, sign, send", async () => {
    const { chain, book, controller, user } = setup();
    const r = await card(controller, book);
    expect(r.calls.map((c) => c.step)).toEqual(["wrap", "approve"]);
    const done = (await controller.approve(r.id, r.digest)) as LimitOrderRecord;
    expect(done.state).toBe("done");
    expect(chain.sent.map((t) => t.to?.toLowerCase())).toEqual([WETH.toLowerCase(), WETH.toLowerCase()]);
    expect(chain.allowanceOf(WETH, user)).toBe(ONE / 10n);
    expect(book.posted).toHaveLength(1);
    expect(book.posted[0]).toMatchObject({ receiver: user, from: user, sellAmount: (ONE / 10n).toString(), buyAmount: (310n * ONE).toString(), feeAmount: "0", partiallyFillable: false, appData: "{}" });
    expect(parseOrderUid(r.uid)?.owner).toBe(user);
  });

  it("a transaction that never confirms stops the steps; on a local chain it names MetaMask's old count", async () => {
    let clock = Date.now();
    let waiting = false;
    // Once the steps run, every look at the clock is 20 seconds later, so the 3-minute wait runs out quickly.
    const { chain, book, controller } = setup({ now: () => (waiting ? (clock += 20_000) : clock) });
    const r = await card(controller, book);
    chain.receiptStatus = "pending";
    waiting = true;
    const done = await controller.approve(r.id, r.digest);
    expect(done.state).toBe("failed");
    expect(done.error?.message).toMatch(/not confirmed yet.*Clear activity tab data/);
    expect(book.posted).toHaveLength(0);
  });

  it("a network that cannot be reached is not reported as a transaction still waiting (#351)", async () => {
    let clock = Date.now();
    let waiting = false;
    const { chain, book, controller } = setup({ now: () => (waiting ? (clock += 20_000) : clock) });
    const r = await card(controller, book);
    const real = chain.request.bind(chain);
    chain.request = async (args) => {
      if (args.method === "eth_getTransactionReceipt") throw new Error("fetch failed: connect ECONNREFUSED 127.0.0.1:8545");
      return real(args);
    };
    waiting = true;
    const done = await controller.approve(r.id, r.digest);
    expect(done.state).toBe("failed");
    expect(done.error?.code).toBe("RPC_ERROR");
    expect(done.error?.message).toMatch(/network could not be reached.*local test chain is running/);
    expect(done.error?.message).not.toMatch(/not confirmed yet|Clear activity/);
    expect(book.posted).toHaveLength(0);
  });

  it("a network that stops answering after the transaction was seen waiting is also reported as unreachable (#351)", async () => {
    let clock = Date.now();
    let waiting = false;
    const { chain, book, controller } = setup({ now: () => (waiting ? (clock += 20_000) : clock) });
    const r = await card(controller, book);
    chain.receiptStatus = "pending";
    const real = chain.request.bind(chain);
    let looks = 0;
    chain.request = async (args) => {
      if (args.method === "eth_getTransactionReceipt" && ++looks > 2) throw new Error("fetch failed");
      return real(args);
    };
    waiting = true;
    const done = await controller.approve(r.id, r.digest);
    expect(done.state).toBe("failed");
    expect(done.error?.message).toMatch(/network could not be reached/);
  });

  it("a transaction the network no longer knows (sped up, cancelled or dropped) is reported as such (#351)", async () => {
    let clock = Date.now();
    let waiting = false;
    const { chain, book, controller } = setup({ now: () => (waiting ? (clock += 20_000) : clock) });
    const r = await card(controller, book);
    chain.receiptStatus = "pending";
    const request = chain.request.bind(chain);
    chain.request = async (a) => (a.method === "eth_getTransactionByHash" ? null : request(a));
    waiting = true;
    const done = await controller.approve(r.id, r.digest);
    expect(done.state).toBe("failed");
    expect(done.error?.message).toMatch(/no longer knows it.*sped up or cancelled/);
    expect(book.posted).toHaveLength(0);
  });

  it("a wallet that cannot be reached while the wrap and approval are pending is reported as such (#351)", async () => {
    let clock = Date.now();
    let waiting = false;
    const { chain, book, controller } = setup({ atomic: "supported", now: () => (waiting ? (clock += 20_000) : clock) });
    const r = await card(controller, book);
    const request = chain.request.bind(chain);
    chain.request = async (a) => {
      if (a.method === "wallet_getCallsStatus") throw new Error("wallet disconnected");
      return request(a);
    };
    waiting = true;
    const done = await controller.approve(r.id, r.digest);
    expect(done).toMatchObject({ state: "failed", error: { code: "BATCH_STATUS_UNKNOWN" } });
    expect(done.error?.message).toMatch(/could not reach your wallet/);
    expect(chain.calls).not.toContain("eth_signTypedData_v4");
  });

  it("one MetaMask confirmation for wrap and approve when the wallet can batch", async () => {
    const { chain, book, controller } = setup({ atomic: "supported" });
    const r = await card(controller, book);
    const done = await controller.approve(r.id, r.digest);
    expect(done.state).toBe("done");
    expect(chain.sentBatches).toHaveLength(1);
    expect(chain.sent).toHaveLength(0);
    expect(done.steps.filter((s) => s.batched).map((s) => s.kind)).toEqual(["wrap", "approve"]);
  });

  it("a batch MetaMask changed is caught and nothing is signed", async () => {
    const { chain, book, controller } = setup({ atomic: "supported" });
    chain.batchBehaviour = "tamper";
    const r = await card(controller, book);
    const out = await controller.approve(r.id, r.digest);
    expect(out).toMatchObject({ state: "failed", error: { code: "BATCH_MISMATCH" } });
    expect(chain.calls).not.toContain("eth_signTypedData_v4");
    expect(book.posted).toHaveLength(0);
  });

  it("a single transaction MetaMask changed is caught and nothing is signed", async () => {
    const { chain, book, controller } = setup();
    chain.walletBehaviour = "tamper";
    const r = await card(controller, book);
    expect(await controller.approve(r.id, r.digest)).toMatchObject({ state: "failed", error: { code: "APPROVAL_MISMATCH" } });
    expect(book.posted).toHaveLength(0);
  });

  it("a signature that is not the user's is never sent to CoW", async () => {
    const { chain, book, controller } = setup();
    chain.signer = Wallet.createRandom();
    const r = await card(controller, book);
    expect(await controller.approve(r.id, r.digest)).toMatchObject({ state: "failed", error: { code: "SIGNATURE_MISMATCH" } });
    expect(book.posted).toHaveLength(0);
  });

  it("an order book that answers with another order ID is reported", async () => {
    const { book, controller } = setup();
    const r = await card(controller, book);
    book.answerUid = () => `0x${"22".repeat(56)}` as Hex;
    expect(await controller.approve(r.id, r.digest)).toMatchObject({ state: "failed", error: { code: "ORDER_MISMATCH" } });
  });

  it("a changed digest, a second approve and an expired card are refused", async () => {
    let now = 1_000_000;
    const { book, controller } = setup({ now: () => now });
    const r = await card(controller, book);
    await expect(controller.approve(r.id, "sha256:00")).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
    now += 11 * 60_000;
    await expect(controller.approve(r.id, r.digest)).rejects.toMatchObject({ code: "PROPOSAL_EXPIRED" });
    expect(book.posted).toHaveLength(0);
  });

  it("a switched account stops the steps before anything is sent", async () => {
    const { chain, book, controller } = setup();
    const r = await card(controller, book);
    chain.switchAccount(Wallet.createRandom().address);
    const out = await controller.approve(r.id, r.digest);
    expect(out.state).toBe("failed");
    expect(chain.sent).toHaveLength(0);
  });

  it("rejecting the signature reports the leftovers; undo cards reverse them", async () => {
    const { chain, book, controller, user } = setup();
    chain.signReject = true;
    const r = await card(controller, book);
    const out = (await controller.approve(r.id, r.digest)) as LimitOrderRecord;
    expect(out.state).toBe("rejected_by_user");
    expect(out.leftovers).toEqual({ wrappedRaw: (ONE / 10n).toString(), approvedRaw: (ONE / 10n).toString() });
    const unwrap = controller.proposeCleanup(r.id, "unwrap");
    expect((await controller.approve(unwrap.id, unwrap.digest)).state).toBe("done");
    expect(chain.balanceOf(WETH, user)).toBe(0n);
    const revoke = controller.proposeCleanup(r.id, "revoke");
    expect((await controller.approve(revoke.id, revoke.digest)).state).toBe("done");
    expect(chain.allowanceOf(WETH, user)).toBe(0n);
    expect(() => controller.proposeCleanup(r.id, "revoke")).toThrow(AccessLayerError);
  });

  it("a below-market order needs the tick", async () => {
    const { book, controller } = setup({ typed: ["sell 0.1 ETH at 2900"] });
    const r = await card(controller, book, { ...ORDER, limitPrice: "2900" });
    expect(r.needsBelowMarketTick).toBe(true);
    await expect(controller.approve(r.id, r.digest)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    expect((await controller.approve(r.id, r.digest, ["below_market"])).state).toBe("done");
  });

  it("when the market moves below the limit after the card, nothing is sent", async () => {
    const { chain, book, controller } = setup();
    const r = await card(controller, book);
    chain.rate = 3200n; // the limit of 3100 is now below the market: it would fill at once
    const out = await controller.approve(r.id, r.digest);
    expect(out).toMatchObject({ state: "failed", error: { code: "REVALIDATION_FAILED" } });
    expect(chain.sent).toHaveLength(0);
  });
});

describe("limit orders: status", () => {
  it("a status check that cannot reach CoW says so and keeps the chain's answer", async () => {
    const { book, controller } = setup();
    const r = await card(controller, book);
    await controller.approve(r.id, r.digest);
    book.getOrder = async () => {
      throw new AccessLayerError("ORDER_BOOK_UNAVAILABLE", "down");
    };
    const after = await controller.refreshOrder(r.id);
    expect(after.order).toMatchObject({ status: "open", bookUnreachable: true });
    expect(after.order?.checkedAt).toBeGreaterThan(0);
    book.getOrder = async () => null;
    expect((await controller.refreshOrder(r.id)).order).toMatchObject({ status: "open", bookUnreachable: false });
  });
});

describe("limit orders: storage", () => {
  it("cards survive a reload; one that was running is marked interrupted", async () => {
    const store = new MemoryLimitStore();
    const a = setup({ store });
    const r = await card(a.controller, a.book);
    await a.controller.approve(r.id, r.digest);
    const saved = store.load() as { id: string; state: string }[];
    const running = JSON.parse(JSON.stringify(saved)) as { id: string; state: string }[];
    running[0]!.state = "running";
    store.save(running);
    const b = setup({ store });
    const back = b.controller.get(r.id) as LimitOrderRecord;
    expect(back.state).toBe("failed");
    expect(back.error?.code).toBe("INTERRUPTED");
    expect(typeof back.calls[0]?.value).toBe("bigint");
    // A card that was waiting when the page closed comes back as history, never approvable.
    const waiting = await card(b.controller, b.book);
    const c = setup({ store });
    expect(c.controller.get(waiting.id).state).toBe("expired");
    await expect(c.controller.approve(waiting.id, waiting.digest)).rejects.toMatchObject({ code: "PROPOSAL_EXPIRED" });
    // Garbage in storage is ignored, not trusted.
    store.save([{ id: 1 }, null, "x"]);
    expect(setup({ store }).controller.list()).toEqual([]);
  });
});

describe("limit orders: spending budgets (#108)", () => {
  /** The controller's own guard, over a spending record the tests can read. */
  function budgeted(ethPerDay: bigint) {
    const budgets: Budget[] = [{ asset: "ETH", window: "day", amount: ethPerDay }];
    const now = () => 1_800_000_000_000;
    const ledger = new SpendLedger(new MemorySpendStore(), now);
    const guard = new BudgetGuard({ policy: () => ({ allowedChainIds: [31337], maxNativeTransferWei: ONE, requireApproval: true, budgets }), spends: ledger, tokens: new TokenRegistry([]), now });
    return { guard, ledger, s: setup({ budget: guard }) };
  }

  it("refuses an order whose sell amount would go over the budget", async () => {
    const { s } = budgeted(ONE / 20n);
    const out = await s.controller.proposeLimitOrder(ORDER);
    expect(out.status).toBe("failed");
    if (out.status === "failed") expect(out.checks.find((c) => c.id === "policy_budget")?.message).toMatch(/over your daily budget of 0\.05 ETH/);
  });

  it("counts a placed order's whole sell amount and its network fee", async () => {
    const { ledger, s } = budgeted(ONE / 2n);
    const r = await card(s.controller, s.book);
    expect(r.checks.find((c) => c.id === "policy_budget")?.status).toBe("pass");
    expect((await s.controller.approve(r.id, r.digest)).state).toBe("done");
    expect(ledger.used("ETH", "day")).toBeGreaterThan(ONE / 10n);
    expect(ledger.used("ETH", "day")).toBeLessThan(ONE / 10n + ONE / 1000n);
  });

  it("is checked again right before the steps: room used meanwhile stops it before anything is sent", async () => {
    const { ledger, s } = budgeted(ONE / 2n);
    const r = await card(s.controller, s.book);
    ledger.tryReserve([], [{ id: "other", spends: [{ asset: "ETH", amount: (45n * ONE) / 100n }] }]);
    const out = await s.controller.approve(r.id, r.digest);
    expect(out).toMatchObject({ state: "failed", error: { code: "REVALIDATION_FAILED" } });
    expect(out.error?.details?.join(" ")).toMatch(/over your daily budget/);
    expect(s.chain.sent).toHaveLength(0);
    expect(s.book.posted).toHaveLength(0);
  });

  it("an order not placed after all keeps only the fee of the steps already sent", async () => {
    const { ledger, s } = budgeted(ONE / 2n);
    s.chain.signReject = true;
    const r = await card(s.controller, s.book);
    expect((await s.controller.approve(r.id, r.digest)).state).toBe("rejected_by_user");
    expect(ledger.used("ETH", "day")).toBeGreaterThan(0n);
    expect(ledger.used("ETH", "day")).toBeLessThan(ONE / 1000n);
  });

  it("an order cancelled before it filled stops counting, apart from its fee", async () => {
    const { ledger, s } = budgeted(ONE / 2n);
    const r = await card(s.controller, s.book);
    await s.controller.approve(r.id, r.digest);
    s.book.getOrder = async () => ({ uid: r.uid, status: "cancelled" }) as unknown as CowApiOrder;
    expect((await s.controller.refreshOrder(r.id)).order?.status).toBe("cancelled");
    expect(ledger.used("ETH", "day")).toBeLessThan(ONE / 1000n);
  });
});
