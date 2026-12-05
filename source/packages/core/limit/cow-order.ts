import { getAddress, Interface, TypedDataEncoder, verifyTypedData } from "ethers";
import type { Address, Hex } from "../wallet/types.js";
import { COW_APP_DATA_HASH } from "../../shared/config/cow.js";

/**
 * CoW Protocol orders as GPv2Settlement checks them (cowprotocol/contracts, GPv2Order.sol and
 * GPv2Signing.sol). Pure functions: no network, no wallet. Everything the user signs is built here
 * from trusted values, never from model text.
 */

/** A sell order with the fields this app allows. Amounts are in the tokens' smallest units. */
export interface CowOrder {
  readonly sellToken: Address;
  readonly buyToken: Address;
  /** Always the owner: the app never lets an order pay anyone else. */
  readonly receiver: Address;
  readonly sellAmount: bigint;
  /** The least the owner accepts for the whole sell amount (the limit). */
  readonly buyAmount: bigint;
  /** Unix seconds (uint32): the order cannot be filled after this. */
  readonly validTo: number;
  readonly appData: Hex;
  /** Always 0: CoW takes its fee from the price improvement, never from the signed amounts. */
  readonly feeAmount: bigint;
  readonly kind: "sell";
  readonly partiallyFillable: false;
  readonly sellTokenBalance: "erc20";
  readonly buyTokenBalance: "erc20";
}

/** EIP-712 domain of GPv2Settlement: fixed name and version, the chain and the settlement contract. */
export interface CowDomain {
  readonly name: "Gnosis Protocol";
  readonly version: "v2";
  readonly chainId: number;
  readonly verifyingContract: Address;
}

export const cowDomain = (chainId: number, settlement: string): CowDomain => ({
  name: "Gnosis Protocol",
  version: "v2",
  chainId,
  verifyingContract: getAddress(settlement) as Address,
});

const DOMAIN_TYPE = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
] as const;

/** Field order and types exactly as GPv2Order.TYPE_HASH (0xd5a25ba2…e489, checked in tests). */
export const ORDER_TYPE = [
  { name: "sellToken", type: "address" },
  { name: "buyToken", type: "address" },
  { name: "receiver", type: "address" },
  { name: "sellAmount", type: "uint256" },
  { name: "buyAmount", type: "uint256" },
  { name: "validTo", type: "uint32" },
  { name: "appData", type: "bytes32" },
  { name: "feeAmount", type: "uint256" },
  { name: "kind", type: "string" },
  { name: "partiallyFillable", type: "bool" },
  { name: "sellTokenBalance", type: "string" },
  { name: "buyTokenBalance", type: "string" },
] as const;

/** `OrderCancellations(bytes[] orderUids)`: what CoW's API accepts for a free cancellation. */
export const CANCELLATIONS_TYPE = [{ name: "orderUids", type: "bytes[]" }] as const;

/** JSON form for `eth_signTypedData_v4`: numbers as decimal strings, so nothing loses precision. */
export interface TypedDataPayload {
  readonly domain: CowDomain;
  readonly types: Record<string, readonly { readonly name: string; readonly type: string }[]>;
  readonly primaryType: string;
  readonly message: Record<string, unknown>;
}

export function orderMessage(order: CowOrder): Record<string, unknown> {
  return {
    sellToken: order.sellToken,
    buyToken: order.buyToken,
    receiver: order.receiver,
    sellAmount: order.sellAmount.toString(),
    buyAmount: order.buyAmount.toString(),
    validTo: order.validTo,
    appData: order.appData,
    feeAmount: order.feeAmount.toString(),
    kind: order.kind,
    partiallyFillable: order.partiallyFillable,
    sellTokenBalance: order.sellTokenBalance,
    buyTokenBalance: order.buyTokenBalance,
  };
}

export function orderTypedData(order: CowOrder, domain: CowDomain): TypedDataPayload {
  return { domain, types: { EIP712Domain: DOMAIN_TYPE, Order: ORDER_TYPE }, primaryType: "Order", message: orderMessage(order) };
}

export function cancellationTypedData(orderUids: readonly Hex[], domain: CowDomain): TypedDataPayload {
  return {
    domain,
    types: { EIP712Domain: DOMAIN_TYPE, OrderCancellations: CANCELLATIONS_TYPE },
    primaryType: "OrderCancellations",
    message: { orderUids: [...orderUids] },
  };
}

/** Types without EIP712Domain, as ethers wants them. */
function encoderTypes(payload: TypedDataPayload): Record<string, { name: string; type: string }[]> {
  const out: Record<string, { name: string; type: string }[]> = {};
  for (const [k, v] of Object.entries(payload.types)) if (k !== "EIP712Domain") out[k] = v.map((f) => ({ ...f }));
  return out;
}

/** The EIP-712 digest the wallet signs (and GPv2Settlement recomputes). */
export function typedDataDigest(payload: TypedDataPayload): Hex {
  return TypedDataEncoder.hash({ ...payload.domain }, encoderTypes(payload), payload.message) as Hex;
}

export function domainSeparator(domain: CowDomain): Hex {
  return TypedDataEncoder.hashDomain({ ...domain }) as Hex;
}

/** The address that signed `payload`, or null when the signature is malformed. */
export function recoverTypedDataSigner(payload: TypedDataPayload, signature: Hex): Address | null {
  try {
    return getAddress(verifyTypedData({ ...payload.domain }, encoderTypes(payload), payload.message, signature)) as Address;
  } catch {
    return null;
  }
}

/** Order UID: digest (32 bytes) || owner (20 bytes) || validTo (4 bytes), as GPv2Order.packOrderUidParams. */
export function orderUid(digest: Hex, owner: Address, validTo: number): Hex {
  // error-message-ok: programming error, never reaches a user (callers pass computed values)
  if (!/^0x[0-9a-fA-F]{64}$/.test(digest)) throw new Error("order digest must be 32 bytes");
  // error-message-ok: programming error, never reaches a user (callers pass computed values)
  if (!Number.isInteger(validTo) || validTo < 0 || validTo > 0xffffffff) throw new Error("validTo must fit in uint32");
  return `0x${digest.slice(2)}${owner.slice(2)}${validTo.toString(16).padStart(8, "0")}`.toLowerCase() as Hex;
}

export const ORDER_UID_PATTERN = /^0x[0-9a-fA-F]{112}$/;

/** The parts of an order UID, or null when it is not 56 bytes of hex. */
export function parseOrderUid(uid: string): { readonly digest: Hex; readonly owner: Address; readonly validTo: number } | null {
  if (!ORDER_UID_PATTERN.test(uid)) return null;
  const hex = uid.slice(2).toLowerCase();
  return {
    digest: `0x${hex.slice(0, 64)}` as Hex,
    owner: getAddress(`0x${hex.slice(64, 104)}`) as Address,
    validTo: Number.parseInt(hex.slice(104, 112), 16),
  };
}

/** Builds the app's only order shape. Callers have already checked tokens, amounts and expiry. */
export function buildSellOrder(p: {
  readonly owner: Address;
  readonly sellToken: Address;
  readonly buyToken: Address;
  readonly sellAmount: bigint;
  readonly buyAmount: bigint;
  readonly validTo: number;
}): CowOrder {
  return {
    sellToken: getAddress(p.sellToken) as Address,
    buyToken: getAddress(p.buyToken) as Address,
    receiver: getAddress(p.owner) as Address,
    sellAmount: p.sellAmount,
    buyAmount: p.buyAmount,
    validTo: p.validTo,
    appData: COW_APP_DATA_HASH as Hex,
    feeAmount: 0n,
    kind: "sell",
    partiallyFillable: false,
    sellTokenBalance: "erc20",
    buyTokenBalance: "erc20",
  };
}

/* ---- Prices ---- */

/** How the user wrote the price: buy-token per 1 sell-token ("2500 USDC per ETH" when selling ETH), or the inverse. */
export type PriceUnit = "buy_per_sell" | "sell_per_buy";

/** A positive decimal as numerator / 10^scale, or null when it is not a plain positive decimal. */
export function parseDecimal(text: string, maxFractionDigits = 18): { readonly num: bigint; readonly scale: number } | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m) return null;
  const fraction = m[2] ?? "";
  if (fraction.length > maxFractionDigits || (m[1] as string).length > 30) return null;
  const num = BigInt(`${m[1]}${fraction}`);
  if (num === 0n) return null;
  return { num, scale: fraction.length };
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/**
 * The least the order may receive for `sellAmount` at the user's limit price, rounded UP so the
 * effective price is never worse for the user than the price they wrote. Null when the price is not
 * a plain positive decimal or the result is zero.
 */
export function minBuyAmount(
  sellAmount: bigint,
  price: string,
  unit: PriceUnit,
  decimals: { readonly sell: number; readonly buy: number },
): bigint | null {
  const p = parseDecimal(price);
  if (!p || sellAmount <= 0n) return null;
  const tenBuy = 10n ** BigInt(decimals.buy);
  const tenSell = 10n ** BigInt(decimals.sell);
  const tenScale = 10n ** BigInt(p.scale);
  const out =
    unit === "buy_per_sell"
      ? ceilDiv(sellAmount * p.num * tenBuy, tenScale * tenSell)
      : ceilDiv(sellAmount * tenScale * tenBuy, p.num * tenSell);
  return out > 0n ? out : null;
}

/**
 * `a / b` for two token amounts (a with `aDecimals`, b with `bDecimals`), as a decimal string with
 * up to `digits` significant digits. Display only.
 */
export function ratioText(a: bigint, aDecimals: number, b: bigint, bDecimals: number, digits = 8): string {
  if (b === 0n) return "—";
  // value = a * 10^bDecimals / (b * 10^aDecimals), computed with 36 extra decimals then trimmed.
  const extra = 36;
  const scaled = (a * 10n ** BigInt(bDecimals + extra)) / (b * 10n ** BigInt(aDecimals));
  const whole = scaled / 10n ** BigInt(extra);
  const fraction = (scaled % 10n ** BigInt(extra)).toString().padStart(extra, "0");
  if (whole > 0n) {
    const wholeText = whole.toString();
    const keep = Math.max(0, digits - wholeText.length);
    const f = fraction.slice(0, keep).replace(/0+$/, "");
    return f ? `${wholeText}.${f}` : wholeText;
  }
  const firstNonZero = fraction.search(/[1-9]/);
  if (firstNonZero === -1) return "0";
  const f = fraction.slice(0, firstNonZero + digits).replace(/0+$/, "");
  return `0.${f}`;
}

/** How much worse than the market a limit is, in basis points (negative: better than the market). */
export function belowMarketBps(buyAmount: bigint, marketBuyAmount: bigint): number {
  if (marketBuyAmount <= 0n) return 0;
  return Number(((marketBuyAmount - buyAmount) * 10_000n) / marketBuyAmount);
}

/* ---- Contract calls ---- */

const settlementAbi = new Interface([
  "function filledAmount(bytes orderUid) view returns (uint256)",
  "function invalidateOrder(bytes orderUid)",
]);
const wethAbi = new Interface(["function deposit() payable", "function withdraw(uint256 wad)"]);

export const encodeFilledAmount = (uid: Hex): Hex => settlementAbi.encodeFunctionData("filledAmount", [uid]) as Hex;
export const encodeInvalidateOrder = (uid: Hex): Hex => settlementAbi.encodeFunctionData("invalidateOrder", [uid]) as Hex;
export const encodeWethDeposit = (): Hex => wethAbi.encodeFunctionData("deposit", []) as Hex;
export const encodeWethWithdraw = (amount: bigint): Hex => wethAbi.encodeFunctionData("withdraw", [amount]) as Hex;

/** `filledAmount` after `invalidateOrder`: the settlement marks the order as fully used. */
export const INVALIDATED_FILLED_AMOUNT = 2n ** 256n - 1n;

/** keccak256 of `Trade(address,address,address,uint256,uint256,uint256,bytes)`. */
export const TRADE_EVENT_TOPIC = "0xa07a543ab8a018198e99ca0184c93fe9050a79400a0a723441f84de1d972cc17" as Hex;
const tradeAbi = new Interface([
  "event Trade(address indexed owner, address sellToken, address buyToken, uint256 sellAmount, uint256 buyAmount, uint256 feeAmount, bytes orderUid)",
]);

/** A Trade log's fields, or null when it is not a well-formed Trade event. Log data is untrusted contract output. */
export function decodeTradeLog(log: { readonly topics: readonly Hex[]; readonly data: Hex }): {
  readonly owner: Address;
  readonly sellAmount: bigint;
  readonly buyAmount: bigint;
  readonly orderUid: Hex;
} | null {
  try {
    const parsed = tradeAbi.parseLog({ topics: [...log.topics], data: log.data });
    if (!parsed) return null;
    return {
      owner: getAddress(parsed.args[0] as string) as Address,
      sellAmount: BigInt(parsed.args[3] as bigint),
      buyAmount: BigInt(parsed.args[4] as bigint),
      orderUid: (parsed.args[6] as string).toLowerCase() as Hex,
    };
  } catch {
    return null;
  }
}
