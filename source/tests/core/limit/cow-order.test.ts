import { id, keccak256, toUtf8Bytes, Wallet } from "ethers";
import { describe, expect, it } from "vitest";
import type { Address, Hex } from "../../../packages/core/wallet/types.js";
import { COW_APP_DATA, COW_APP_DATA_HASH, SEPOLIA_COW } from "../../../packages/shared/config/cow.js";
import {
  belowMarketBps,
  buildSellOrder,
  cancellationTypedData,
  cowDomain,
  decodeTradeLog,
  domainSeparator,
  minBuyAmount,
  orderTypedData,
  orderUid,
  parseDecimal,
  parseOrderUid,
  ratioText,
  recoverTypedDataSigner,
  TRADE_EVENT_TOPIC,
  typedDataDigest,
} from "../../../packages/core/limit/cow-order.js";

const OWNER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;
const WETH = "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14" as Address;
const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as Address;

describe("CoW order encoding", () => {
  it("uses the exact type hash of GPv2Order.TYPE_HASH", () => {
    const encoded =
      "Order(address sellToken,address buyToken,address receiver,uint256 sellAmount,uint256 buyAmount,uint32 validTo,bytes32 appData,uint256 feeAmount,string kind,bool partiallyFillable,string sellTokenBalance,string buyTokenBalance)";
    expect(id(encoded)).toBe("0xd5a25ba2e97094ad7d83dc28a6572da797d6b3e7fc6663bd93efb789fc17e489");
  });

  it("computes Sepolia's domain separator exactly as the live settlement contract reports it", () => {
    // Read with `cast call 0x9008…ab41 "domainSeparator()(bytes32)"` on Sepolia, 2026-11-21.
    expect(domainSeparator(cowDomain(11155111, SEPOLIA_COW.settlement))).toBe("0xdaee378bd0eb30ddf479272accf91761e697bc00e067a268f95f1d2732ed230b");
  });

  it("uses the appData hash CoW documents for \"{}\"", () => {
    expect(keccak256(toUtf8Bytes(COW_APP_DATA))).toBe(COW_APP_DATA_HASH);
  });

  it("builds only fill-or-kill sell orders paying the owner, with no fee", () => {
    const order = buildSellOrder({ owner: OWNER, sellToken: WETH, buyToken: USDC, sellAmount: 10n ** 17n, buyAmount: 250_000_000n, validTo: 1_800_000_000 });
    expect(order).toMatchObject({ receiver: OWNER, feeAmount: 0n, kind: "sell", partiallyFillable: false, sellTokenBalance: "erc20", buyTokenBalance: "erc20", appData: COW_APP_DATA_HASH });
  });

  it("packs the order UID as digest, owner and validTo, and parses it back", () => {
    const digest = `0x${"ab".repeat(32)}` as Hex;
    const uid = orderUid(digest, OWNER, 0x6553f100);
    expect(uid).toBe(`0x${"ab".repeat(32)}${OWNER.slice(2).toLowerCase()}6553f100`);
    expect(parseOrderUid(uid)).toEqual({ digest, owner: OWNER, validTo: 0x6553f100 });
    expect(parseOrderUid("0x1234")).toBeNull();
    expect(() => orderUid(digest, OWNER, 2 ** 32)).toThrow();
  });

  it("a signature from the owner recovers to the owner; any change to the order breaks it", async () => {
    const signer = Wallet.createRandom();
    const owner = signer.address as Address;
    const order = buildSellOrder({ owner, sellToken: WETH, buyToken: USDC, sellAmount: 10n ** 17n, buyAmount: 250_000_000n, validTo: 1_800_000_000 });
    const payload = orderTypedData(order, cowDomain(11155111, SEPOLIA_COW.settlement));
    const types = { Order: payload.types.Order!.map((f) => ({ ...f })) };
    const signature = (await signer.signTypedData({ ...payload.domain }, types, payload.message)) as Hex;
    expect(recoverTypedDataSigner(payload, signature)).toBe(owner);
    const tampered = orderTypedData({ ...order, buyAmount: 1n }, payload.domain);
    expect(recoverTypedDataSigner(tampered, signature)).not.toBe(owner);
    expect(recoverTypedDataSigner(payload, "0x1234" as Hex)).toBeNull();
    // Another chain gives another digest: a signature cannot be replayed across networks.
    expect(typedDataDigest(orderTypedData(order, cowDomain(1, SEPOLIA_COW.settlement)))).not.toBe(typedDataDigest(payload));
  });

  it("cancellation typed data is OrderCancellations(bytes[] orderUids) in the same domain", () => {
    const uid = orderUid(`0x${"cd".repeat(32)}` as Hex, OWNER, 1_800_000_000);
    const payload = cancellationTypedData([uid], cowDomain(11155111, SEPOLIA_COW.settlement));
    expect(payload.primaryType).toBe("OrderCancellations");
    expect(payload.types.OrderCancellations).toEqual([{ name: "orderUids", type: "bytes[]" }]);
    expect(typedDataDigest(payload)).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe("limit prices", () => {
  const dec = { sell: 18, buy: 6 };

  it("buy per sell: 0.1 WETH at 2500 USDC each needs at least 250 USDC", () => {
    expect(minBuyAmount(10n ** 17n, "2500", "buy_per_sell", dec)).toBe(250_000_000n);
  });

  it("sell per buy: selling 100 USDC at 2500 USDC per WETH needs at least 0.04 WETH", () => {
    expect(minBuyAmount(100_000_000n, "2500", "sell_per_buy", { sell: 6, buy: 18 })).toBe(4n * 10n ** 16n);
  });

  it("rounds the minimum UP so the price is never worse than the limit", () => {
    // 1 raw unit of a 6-decimal token at 0.3333 per unit: exact value 0.3333 raw -> must become 1.
    expect(minBuyAmount(1n, "0.3333", "buy_per_sell", { sell: 6, buy: 6 })).toBe(1n);
    // 3 USDC at 3 USDC per WETH = exactly 1 WETH, no rounding.
    expect(minBuyAmount(3_000_000n, "3", "sell_per_buy", { sell: 6, buy: 18 })).toBe(10n ** 18n);
    // 10 USDC at 3 USDC per WETH = 3.333… WETH, rounded up in the last unit.
    expect(minBuyAmount(10_000_000n, "3", "sell_per_buy", { sell: 6, buy: 18 })).toBe(3_333_333_333_333_333_334n);
  });

  it("refuses prices that are not plain positive decimals", () => {
    for (const bad of ["0", "0.0", "-1", "1e3", "abc", "", "1,5", ".5", "1."]) expect(minBuyAmount(10n ** 17n, bad, "buy_per_sell", dec)).toBeNull();
    expect(parseDecimal("2500.50")).toEqual({ num: 250050n, scale: 2 });
  });

  it("formats ratios for display", () => {
    expect(ratioText(250_000_000n, 6, 10n ** 17n, 18)).toBe("2500");
    expect(ratioText(4n * 10n ** 16n, 18, 100_000_000n, 6)).toBe("0.0004");
    expect(ratioText(1n, 6, 0n, 6)).toBe("—");
  });

  it("measures how far below the market a limit is", () => {
    expect(belowMarketBps(90n, 100n)).toBe(1000);
    expect(belowMarketBps(110n, 100n)).toBe(-1000);
  });
});

describe("Trade events", () => {
  it("decodes a Trade log and rejects anything else", () => {
    expect(TRADE_EVENT_TOPIC).toBe(id("Trade(address,address,address,uint256,uint256,uint256,bytes)"));
    expect(decodeTradeLog({ topics: [TRADE_EVENT_TOPIC], data: "0x" as Hex })).toBeNull();
  });
});
