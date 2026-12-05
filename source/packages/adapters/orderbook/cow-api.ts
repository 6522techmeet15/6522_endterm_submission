import { z } from "zod";
import type { Address, Hex } from "../../core/wallet/types.js";
import { AccessLayerError } from "../../shared/errors/errors.js";

/**
 * Client for CoW Protocol's order book API (crates/orderbook/openapi.yml in cowprotocol/services).
 * Everything it returns is untrusted outside data: replies are checked against a strict shape, and
 * the server's own text (error descriptions) is never shown or passed on; known error types map to
 * the app's own messages. Only the limit-order controller uses it; agents never reach it directly.
 */

export const DEFAULT_COW_TIMEOUT_MS = 15_000;

const uint = z.string().regex(/^(0|[1-9][0-9]*)$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const uid = z.string().regex(/^0x[0-9a-fA-F]{112}$/);

export const COW_ORDER_STATUSES = ["presignaturePending", "open", "fulfilled", "cancelled", "expired"] as const;
export type CowApiStatus = (typeof COW_ORDER_STATUSES)[number];

/** The part of CoW's `Order` the app reads. Unknown extra fields are ignored, never used. */
const OrderSchema = z
  .object({
    uid,
    owner: address,
    sellToken: address,
    buyToken: address,
    receiver: address.nullable().optional(),
    sellAmount: uint,
    buyAmount: uint,
    validTo: z.number().int().nonnegative(),
    appData: z.string().max(2000),
    feeAmount: uint,
    kind: z.enum(["sell", "buy"]),
    partiallyFillable: z.boolean(),
    status: z.enum(COW_ORDER_STATUSES),
    executedSellAmount: uint,
    executedBuyAmount: uint,
    invalidated: z.boolean(),
    creationDate: z.string().max(64),
    signingScheme: z.string().max(32).optional(),
  })
  .passthrough();

export interface CowApiOrder {
  readonly uid: Hex;
  readonly owner: Address;
  readonly sellToken: Address;
  readonly buyToken: Address;
  readonly receiver: Address | null;
  readonly sellAmount: bigint;
  readonly buyAmount: bigint;
  readonly validTo: number;
  readonly appData: string;
  readonly feeAmount: bigint;
  readonly kind: "sell" | "buy";
  readonly partiallyFillable: boolean;
  readonly status: CowApiStatus;
  readonly executedSellAmount: bigint;
  readonly executedBuyAmount: bigint;
  readonly invalidated: boolean;
  readonly creationDate: string;
}

/** What `POST /api/v1/orders` takes (OrderCreation). Amounts as decimal strings. */
export interface CowOrderCreation {
  readonly sellToken: Address;
  readonly buyToken: Address;
  readonly receiver: Address;
  readonly sellAmount: string;
  readonly buyAmount: string;
  readonly validTo: number;
  readonly appData: string;
  readonly appDataHash: Hex;
  readonly feeAmount: string;
  readonly kind: "sell";
  readonly partiallyFillable: false;
  readonly sellTokenBalance: "erc20";
  readonly buyTokenBalance: "erc20";
  readonly signingScheme: "eip712";
  readonly signature: Hex;
  readonly from: Address;
}

export interface CowOrderBook {
  /** Sends a signed order; resolves with the UID the order book assigned. */
  postOrder(order: CowOrderCreation): Promise<Hex>;
  /** One order, or null when the order book does not know it. */
  getOrder(orderUid: Hex): Promise<CowApiOrder | null>;
  /** The owner's most recent orders, newest first. */
  listOrders(owner: Address, limit?: number): Promise<CowApiOrder[]>;
  /** Free cancellation: the owner's EIP-712 signature over `OrderCancellations`. */
  cancelOrders(request: { readonly orderUids: readonly Hex[]; readonly signature: Hex }): Promise<void>;
}

const UNREACHABLE_MESSAGE =
  "Could not reach CoW's order book, so nothing was sent to it. Check your internet connection, then try again.";
const UNREADABLE_MESSAGE = "CoW's order book sent a reply ETHPS could not read, so it was not used. Try again in a moment.";

/** CoW error types (OrderPostError.errorType) in the app wording. Unknown types get a general message. */
const POST_ERRORS: Readonly<Record<string, string>> = {
  DuplicatedOrder: "CoW already has this exact order, so it was not placed twice. Ask the assistant to list your limit orders.",
  InsufficientBalance: "CoW refused the order because your balance of the token you sell is too low. Add more, or place a smaller order.",
  InsufficientAllowance: "CoW refused the order because it may not yet take the token you sell. Approve it for at least this amount, then place the order again.",
  InvalidSignature: "CoW refused the order because the signature did not match it. Nothing was placed; ask the assistant to propose the order again.",
  WrongOwner: "CoW refused the order because it was signed by another account. Check the account selected in MetaMask, then place the order again.",
  MissingFrom: "CoW refused the order because the sending account was missing. Ask the assistant to propose the order again.",
  ZeroAmount: "CoW refused the order because an amount was zero. Ask for a larger amount.",
  SellAmountOverflow: "CoW refused the order because the amount is too large. Ask for a smaller amount.",
  InsufficientValidTo: "CoW refused the order because it would expire too soon. Ask for a longer expiry, then place it again.",
  ExcessiveValidTo: "CoW refused the order because its expiry is too far away. Ask for a shorter expiry, then place it again.",
  SameBuyAndSellToken: "CoW refused the order because it buys and sells the same token. Choose two different tokens.",
  UnsupportedToken: "CoW does not trade one of these tokens, so the order was not placed. Choose another token.",
  TooManyLimitOrders: "CoW refused the order because this account has too many open limit orders. Cancel some, then try again.",
  InvalidNativeSellToken: "CoW cannot sell plain ETH in an order. Sell WETH instead; the assistant can wrap ETH first.",
  TransferSimulationFailed: "CoW could not move the token you sell in a test run, so the order was not placed. This token may not work with CoW; choose another token.",
  UnsupportedOrderType: "CoW does not accept this kind of order, so it was not placed. Ask the assistant to propose it again.",
  IncompatibleSigningScheme: "CoW does not accept this kind of signature, so the order was not placed. Ask the assistant to propose it again.",
  InvalidAppData: "CoW refused the order because of its extra data field, so it was not placed. Ask the assistant to propose it again.",
  AppDataHashMismatch: "CoW refused the order because of its extra data field, so it was not placed. Ask the assistant to propose it again.",
  QuoteNotFound: "CoW could not price this order, so it was not placed. Try again in a moment, or choose another pair of tokens.",
  TooMuchGas: "CoW refused the order because filling it would cost too much gas. Choose another pair of tokens.",
};
const POST_ERROR_DEFAULT = "CoW refused the order, so nothing was placed. Ask the assistant to propose it again; if it keeps happening, try another amount or pair of tokens.";

const CANCEL_ERRORS: Readonly<Record<string, string>> = {
  AlreadyCancelled: "CoW already has this order as cancelled. Nothing else needs to be done.",
  OrderFullyExecuted: "CoW could not cancel the order because it is already filled. Check your balances.",
  OrderExpired: "CoW could not cancel the order because it has already expired. Nothing else needs to be done.",
  OrderNotFound: "CoW does not know this order, so it could not be cancelled. Ask the assistant to list your limit orders.",
  WrongOwner: "CoW refused the cancellation because it was signed by another account. Select the order owner in MetaMask, then try again.",
  InvalidSignature: "CoW refused the cancellation because the signature did not match. Try again.",
  OnChainOrder: "CoW cannot cancel this order for free. Use the on-chain cancellation instead, which costs a network fee.",
};
const CANCEL_ERROR_DEFAULT = "CoW refused the cancellation, so the order may still be open. Try again, or use the on-chain cancellation, which costs a network fee.";

function rejected(message: string): AccessLayerError {
  return new AccessLayerError("ORDER_REJECTED", message);
}

function toOrder(raw: z.infer<typeof OrderSchema>): CowApiOrder {
  return {
    uid: raw.uid.toLowerCase() as Hex,
    owner: raw.owner as Address,
    sellToken: raw.sellToken as Address,
    buyToken: raw.buyToken as Address,
    receiver: (raw.receiver ?? null) as Address | null,
    sellAmount: BigInt(raw.sellAmount),
    buyAmount: BigInt(raw.buyAmount),
    validTo: raw.validTo,
    appData: raw.appData,
    feeAmount: BigInt(raw.feeAmount),
    kind: raw.kind,
    partiallyFillable: raw.partiallyFillable,
    status: raw.status,
    executedSellAmount: BigInt(raw.executedSellAmount),
    executedBuyAmount: BigInt(raw.executedBuyAmount),
    invalidated: raw.invalidated,
    creationDate: raw.creationDate,
  };
}

/** HTTP client. `baseUrl` comes from the trusted config (`COW[network].apiBaseUrl`). */
export class HttpCowOrderBook implements CowOrderBook {
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(baseUrl: string, fetchImpl: typeof fetch = (input, init) => fetch(input, init), timeoutMs = DEFAULT_COW_TIMEOUT_MS) {
    this.#base = baseUrl.replace(/\/+$/, "");
    this.#fetch = fetchImpl;
    this.#timeoutMs = timeoutMs;
  }

  async #send(path: string, init: { method: string; body?: unknown }): Promise<{ status: number; body: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const response = await this.#fetch(`${this.#base}${path}`, {
        method: init.method,
        headers: init.body !== undefined ? { "Content-Type": "application/json", Accept: "application/json" } : { Accept: "application/json" },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        redirect: "error",
        credentials: "omit",
        signal: controller.signal,
      });
      const text = await response.text().catch(() => "");
      let body: unknown;
      try {
        body = text === "" ? undefined : JSON.parse(text);
      } catch {
        body = undefined;
      }
      return { status: response.status, body };
    } catch {
      throw new AccessLayerError("ORDER_BOOK_UNAVAILABLE", UNREACHABLE_MESSAGE);
    } finally {
      clearTimeout(timer);
    }
  }

  async postOrder(order: CowOrderCreation): Promise<Hex> {
    const { status, body } = await this.#send("/api/v1/orders", { method: "POST", body: order });
    if (status === 201 || status === 200) {
      const parsed = uid.safeParse(body);
      if (!parsed.success) throw new AccessLayerError("ORDER_BOOK_UNAVAILABLE", UNREADABLE_MESSAGE);
      return parsed.data.toLowerCase() as Hex;
    }
    if (status === 403) throw rejected("CoW refused orders from this account, so nothing was placed. This cannot be fixed from ETHPS.");
    if (status === 429) throw rejected("CoW is getting too many orders right now, so this one was not placed. Wait a minute, then try again.");
    if (status === 400) {
      const type = (body as { errorType?: unknown } | undefined)?.errorType;
      throw rejected(typeof type === "string" && POST_ERRORS[type] ? (POST_ERRORS[type] as string) : POST_ERROR_DEFAULT);
    }
    if (status === 404) throw rejected("CoW found no way to trade these tokens, so the order was not placed. Choose another pair of tokens.");
    if (status >= 500) throw new AccessLayerError("ORDER_BOOK_UNAVAILABLE", "CoW's order book had a problem and did not take the order. Try again in a moment.");
    throw rejected(POST_ERROR_DEFAULT);
  }

  async getOrder(orderUid: Hex): Promise<CowApiOrder | null> {
    if (!uid.safeParse(orderUid).success) throw new AccessLayerError("INVALID_ARGUMENTS", "That is not a CoW order ID. Ask the assistant to list your limit orders and pick one.");
    const { status, body } = await this.#send(`/api/v1/orders/${orderUid}`, { method: "GET" });
    if (status === 404) return null;
    if (status !== 200) throw new AccessLayerError("ORDER_BOOK_UNAVAILABLE", UNREACHABLE_MESSAGE);
    const parsed = OrderSchema.safeParse(body);
    if (!parsed.success) throw new AccessLayerError("ORDER_BOOK_UNAVAILABLE", UNREADABLE_MESSAGE);
    return toOrder(parsed.data);
  }

  async listOrders(owner: Address, limit = 50): Promise<CowApiOrder[]> {
    if (!address.safeParse(owner).success) throw new AccessLayerError("INVALID_ARGUMENTS", "That is not an account address. Connect MetaMask, then try again.");
    const n = Math.max(1, Math.min(100, Math.floor(limit)));
    const { status, body } = await this.#send(`/api/v1/account/${owner}/orders?offset=0&limit=${n}`, { method: "GET" });
    if (status !== 200) throw new AccessLayerError("ORDER_BOOK_UNAVAILABLE", UNREACHABLE_MESSAGE);
    if (!Array.isArray(body)) throw new AccessLayerError("ORDER_BOOK_UNAVAILABLE", UNREADABLE_MESSAGE);
    const out: CowApiOrder[] = [];
    for (const item of body.slice(0, n)) {
      const parsed = OrderSchema.safeParse(item);
      // One unreadable entry is skipped, not trusted; the rest still count.
      if (parsed.success) out.push(toOrder(parsed.data));
    }
    return out;
  }

  async cancelOrders(request: { readonly orderUids: readonly Hex[]; readonly signature: Hex }): Promise<void> {
    if (request.orderUids.length === 0 || request.orderUids.some((u) => !uid.safeParse(u).success)) {
      throw new AccessLayerError("INVALID_ARGUMENTS", "That is not a CoW order ID. Ask the assistant to list your limit orders and pick one.");
    }
    const { status, body } = await this.#send("/api/v1/orders", {
      method: "DELETE",
      body: { orderUids: request.orderUids, signature: request.signature, signingScheme: "eip712" },
    });
    if (status === 200) return;
    if (status === 404) throw rejected(CANCEL_ERRORS.OrderNotFound as string);
    if (status === 401) throw rejected(CANCEL_ERRORS.InvalidSignature as string);
    if (status === 400) {
      const type = (body as { errorType?: unknown } | undefined)?.errorType;
      throw rejected(typeof type === "string" && CANCEL_ERRORS[type] ? (CANCEL_ERRORS[type] as string) : CANCEL_ERROR_DEFAULT);
    }
    if (status >= 500) throw new AccessLayerError("ORDER_BOOK_UNAVAILABLE", "CoW's order book had a problem and did not take the cancellation. Try again in a moment.");
    throw rejected(CANCEL_ERROR_DEFAULT);
  }
}
