import { sha256, toUtf8Bytes } from "ethers";
import { z } from "zod";
import type { CowApiOrder, CowOrderBook } from "../../adapters/orderbook/cow-api.js";
import type {
  Address,
  BatchCall,
  Hex,
  TransactionReceiptInfo,
  TransactionWallet,
  UnsignedTransaction,
} from "../wallet/types.js";
import { COW_APP_DATA, COW_APP_DATA_HASH, COW_EXPIRY_SECONDS, type CowConfig, type CowExpiry } from "../../shared/config/cow.js";
import { DELEGATION_FRAMEWORK } from "../../shared/config/delegation.js";
import type { NetworkConfig } from "../../shared/config/networks.js";
import type { UniswapConfig } from "../../shared/config/uniswap.js";
import { AccessLayerError, INTERNAL_MESSAGE, toErrorInfo, type ErrorInfo, argumentIssue } from "../../shared/errors/errors.js";
import { batchMismatches, batchSupport } from "../batch/batch.js";
import { sameAddress } from "../wallet/address.js";
import { bestQuoteOut, poolPriceState } from "../swap/pool-reads.js";
import type { SpendingPolicy } from "../permissions/policy.js";
import { budgetAsset, type Spend } from "../permissions/budgets.js";
import type { ListedToken, TokenRegistry } from "../permissions/token-registry.js";
import { addressTopic, decodeUint256, encodeAllowance, encodeApprove, encodeBalanceOf, parseTokenAmount } from "../tokens/erc20.js";
import { c, hasFailure, type CheckResult } from "../validation/checks.js";
import { priceWindowSeconds, swapFairPriceCheck } from "../validation/swap-checks.js";
import {
  belowMarketBps,
  buildSellOrder,
  cancellationTypedData,
  cowDomain,
  decodeTradeLog,
  encodeFilledAmount,
  encodeInvalidateOrder,
  encodeWethDeposit,
  encodeWethWithdraw,
  INVALIDATED_FILLED_AMOUNT,
  minBuyAmount,
  orderMessage,
  orderTypedData,
  orderUid,
  parseDecimal,
  parseOrderUid,
  ratioText,
  recoverTypedDataSigner,
  TRADE_EVENT_TOPIC,
  typedDataDigest,
  type CowOrder,
  type PriceUnit,
  type TypedDataPayload,
} from "./cow-order.js";

/**
 * CoW limit orders: one card, one Approve click, then the steps in order (wrap ETH, approve CoW's
 * relayer, sign the order, send it to CoW's order book). The agent can only propose; everything the
 * user approves is built here from trusted config, the chain and the user's own words.
 */

/* ---- Tunables (app-owned) ---- */

/** A limit this far below the market is refused as a likely mistake (20%). */
export const MAX_BELOW_MARKET_BPS = 2_000;
/** A limit this far above the market gets a note that it may never fill (50%). */
export const FAR_ABOVE_MARKET_BPS = 5_000;
/** The order must still have at least this long to run when it is sent (CoW refuses very short ones). */
export const MIN_REMAINING_VALIDITY_SECONDS = 300;
/** The largest percent from the market a limit may be given as ("10% above"). Below the market, the
 *  MAX_BELOW_MARKET_BPS check still refuses more than 20%. */
export const MAX_PERCENT_FROM_MARKET = 100n;

/** Uniswap's quote for the order's whole sell amount, and the fee tier that gave it. */
interface MarketQuote {
  readonly fee: number;
  readonly amount: bigint;
}

/**
 * The least to receive for a limit given as a percent from the market quote: `market * (100 ± p) / 100`,
 * rounded up so the limit is never worse for the user than the percent they wrote. Null when nothing is left.
 */
export function buyFromMarket(market: bigint, p: { readonly direction: "above" | "below"; readonly num: bigint; readonly scale: number }): bigint | null {
  const hundred = 100n * 10n ** BigInt(p.scale);
  const factor = p.direction === "above" ? hundred + p.num : hundred - p.num;
  if (factor <= 0n) return null;
  const out = (market * factor + hundred - 1n) / hundred;
  return out > 0n ? out : null;
}

/* ---- Public shapes ---- */

export type LimitKind = "limit_order" | "cancel_order" | "unwrap" | "revoke";

export type LimitState =
  /** Waiting for the user's Approve on the card. */
  | "awaiting_user_approval"
  /** Steps are running (MetaMask may be open). */
  | "running"
  /** Limit order: signed and accepted by CoW. Cancel/unwrap/revoke: done. */
  | "done"
  | "rejected_by_user"
  | "failed"
  /** The user dismissed the card before approving. */
  | "cancelled"
  /** Not approved in time. */
  | "expired";

export type StepKind = "wrap" | "approve" | "sign" | "submit" | "cancel_sign" | "cancel_send" | "invalidate" | "unwrap" | "revoke";
export type StepStatus = "todo" | "current" | "done" | "failed" | "skipped";

export interface LimitStep {
  readonly kind: StepKind;
  readonly label: string;
  status: StepStatus;
  txHash?: Hex;
  /** Wrap/approve go in one MetaMask confirmation when this is set. */
  batched?: boolean;
}

export type OrderStatus = "open" | "settling" | "filled" | "cancelled" | "expired";

export interface OrderTracking {
  readonly uid: Hex;
  status: OrderStatus;
  /** How the status was decided, in the user's words. */
  note?: string;
  /** Bought amount (raw), when filled; `verified` when a Trade event on-chain confirmed it. */
  boughtRaw?: string;
  boughtVerified?: boolean;
  /** CoW says this, but the chain does not (yet). */
  apiDisagrees?: boolean;
  /** The last check could not reach CoW's order book; the status shown is what the chain says. */
  bookUnreachable?: boolean;
  checkedAt?: number;
}

/** Side of an order for display; labels come from the trusted list or config, never from a contract. */
export interface LimitAsset {
  readonly address: Address;
  readonly symbol: string;
  readonly decimals: number;
  /** The user named ETH: sold after wrapping, or bought as WETH. */
  readonly fromEth: boolean;
}

interface LimitRecordBase {
  readonly id: string;
  readonly kind: LimitKind;
  state: LimitState;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly chainId: number;
  readonly from: Address;
  readonly digest: string;
  steps: LimitStep[];
  checks: CheckResult[];
  warnings: string[];
  error?: ErrorInfo;
  /** The agent's note, shown as untrusted text. */
  readonly note?: string;
}

export interface LimitOrderRecord extends LimitRecordBase {
  readonly kind: "limit_order";
  readonly sell: LimitAsset;
  readonly buy: LimitAsset;
  readonly sellAmountRaw: string;
  readonly buyAmountRaw: string;
  readonly limitPrice: string;
  readonly priceUnit: PriceUnit;
  /** Set when the user gave the limit as a percent from the market ("10% above"): the app read the market
   *  quote and worked out buyAmountRaw from it; limitPrice is then that result, for display. */
  readonly fromMarket?: { readonly percent: string; readonly direction: "above" | "below" };
  readonly expiry: CowExpiry;
  readonly validTo: number;
  readonly wrapRaw: string;
  readonly approveRaw: string;
  readonly marketBuyRaw: string | null;
  readonly belowMarketBps: number | null;
  readonly needsBelowMarketTick: boolean;
  /** Values found only in pasted text: the user must tick each on the card (as for transfers). */
  readonly pastedValues: readonly ("amount" | "price")[];
  readonly typedData: TypedDataPayload;
  readonly uid: Hex;
  readonly calls: readonly (BatchCall & { readonly step: "wrap" | "approve" })[];
  readonly gasEstimates: readonly string[];
  readonly feeEstimateWei: string | null;
  order?: OrderTracking;
  /** What the steps left behind when the order was not placed: amounts that may be undone. */
  leftovers?: { wrappedRaw: string; approvedRaw: string };
  placedBlock?: string;
}

export interface CancelRecord extends LimitRecordBase {
  readonly kind: "cancel_order";
  readonly mode: "free" | "onchain";
  readonly uid: Hex;
  readonly orderSummary: string;
  readonly typedData?: TypedDataPayload;
  readonly call?: BatchCall;
}

export interface CleanupRecord extends LimitRecordBase {
  readonly kind: "unwrap" | "revoke";
  readonly forId: string;
  readonly token: LimitAsset;
  readonly amountRaw: string;
  readonly call: BatchCall;
}

export type LimitRecord = LimitOrderRecord | CancelRecord | CleanupRecord;

/** Ticks a card may need before Approve is accepted. */
export type LimitTick = "below_market" | "pasted_amount" | "pasted_price";

/** Keeps records as JSON-safe copies (amounts as strings); the controller converts them back. */
export interface LimitStore {
  load(): readonly unknown[];
  save(records: readonly unknown[]): void;
}

export class MemoryLimitStore implements LimitStore {
  #json = "[]";
  load(): readonly unknown[] {
    return JSON.parse(this.#json) as unknown[];
  }
  save(records: readonly unknown[]): void {
    this.#json = JSON.stringify(records);
  }
}

/** A record as plain JSON: bigints become decimal strings. */
export function toStored(r: LimitRecord): unknown {
  return JSON.parse(JSON.stringify(r, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)));
}

const KINDS: readonly LimitKind[] = ["limit_order", "cancel_order", "unwrap", "revoke"];

/** Back from plain JSON; null for anything that is not a record this version wrote. */
export function fromStored(raw: unknown): LimitRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !KINDS.includes(r.kind as LimitKind) || typeof r.digest !== "string" || !Array.isArray(r.steps)) return null;
  const big = (v: unknown): bigint => BigInt(typeof v === "string" || typeof v === "number" ? v : "0");
  const call = (v: unknown) => {
    const x = v as { to: Address; value: unknown; data: Hex } & Record<string, unknown>;
    return { ...x, value: big(x.value) };
  };
  try {
    if (r.kind === "limit_order") return { ...(r as unknown as LimitOrderRecord), calls: ((r.calls as unknown[]) ?? []).map(call) as unknown as LimitOrderRecord["calls"] };
    if (r.kind === "cancel_order") return { ...(r as unknown as CancelRecord), ...(r.call ? { call: call(r.call) } : {}) } as CancelRecord;
    return { ...(r as unknown as CleanupRecord), call: call(r.call) };
  } catch {
    return null;
  }
}

/** One message the user wrote in this chat; pasted text is outside content and never counts. */
export interface UserText {
  readonly text: string;
  readonly pasted: boolean;
}

/**
 * The spending budgets (#108) as limit orders use them (the controller's BudgetGuard). An order counts
 * from the moment its steps start, as all of its sell amount: it may fill at any time while it is open.
 * It stops counting when it is not placed after all, or is cancelled or expires unfilled (its network
 * fee still counts).
 */
export interface LimitOrderBudget {
  check(spends: readonly Spend[]): CheckResult[];
  reserve(items: readonly { readonly id: string; readonly spends: readonly Spend[] }[]): string | null;
  release(id: string): void;
  keepFeeOnly(id: string): void;
}

export interface LimitOrderControllerOptions {
  readonly wallet: TransactionWallet;
  readonly network: NetworkConfig;
  readonly policy: SpendingPolicy;
  /** The daily and weekly spending budgets (#108). Without it limit orders are not counted (tests only). */
  readonly budget?: LimitOrderBudget;
  readonly tokens: TokenRegistry;
  readonly cow: CowConfig;
  readonly orderBook: CowOrderBook;
  /** Market check. Without it limit orders are refused (the price cannot be checked). */
  readonly uniswap?: UniswapConfig;
  /**
   * The user's own messages in the current chat. "not_seen": the app never sees them (an outside
   * assistant chats with the user), so every value needs the user's tick on the card. Without it the
   * value-source check is skipped (tests only).
   */
  readonly userTexts?: (() => readonly UserText[]) | "not_seen";
  readonly store?: LimitStore;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly newId?: () => string;
  readonly proposalTtlMs?: number;
  readonly pollIntervalMs?: number;
  readonly receiptTimeoutMs?: number;
}

export type LimitProposeOutcome =
  | { readonly status: "awaiting_user_approval"; readonly proposalId: string; readonly summary: Record<string, unknown>; readonly message: string }
  | { readonly status: "needs_clarification"; readonly questions: readonly string[] }
  | { readonly status: "invalid"; readonly error: ErrorInfo }
  | { readonly status: "failed"; readonly checks: readonly CheckResult[]; readonly message: string };

/** What the agent may call. No approve, sign or send. */
export interface LimitOrderAgentPort {
  proposeLimitOrder(args: unknown): Promise<LimitProposeOutcome>;
  listLimitOrders(): Promise<Record<string, unknown>>;
  proposeCancelLimitOrder(args: unknown): Promise<LimitProposeOutcome>;
  /** A limit-order, cancellation or undo card's current state by its proposalId; null when this page has none. */
  limitStatus?(proposalId: string): Record<string, unknown> | null;
}

/* ---- Agent arguments ---- */

const amountText = z.string().max(80);
export const LimitOrderArgsSchema = z
  .object({
    sellToken: z.string().max(64).optional(),
    buyToken: z.string().max(64).optional(),
    sellAmount: amountText.optional(),
    limitPrice: amountText.optional(),
    priceUnit: z.enum(["buy_per_sell", "sell_per_buy"]).optional(),
    percentFromMarket: amountText.optional(),
    marketDirection: z.enum(["above", "below"]).optional(),
    expiry: z.enum(["hour", "day", "week", "month"]).optional(),
    chainId: z.number().int().optional(),
    reason: z.string().max(240).optional(),
  })
  .strict();

export const CancelArgsSchema = z
  .object({
    orderId: z.string().max(130),
    mode: z.enum(["free", "onchain"]).optional(),
    reason: z.string().max(240).optional(),
  })
  .strict();

const SET_BY_APP =
  "Limit order arguments are sellToken, buyToken, sellAmount, either limitPrice (with priceUnit) or percentFromMarket (with marketDirection), expiry and an optional reason. The receiver (always the user), fee, contracts and order details are set by the app.";

/* ---- Messages (user-facing) ---- */

export const limitOrdersNotConfigured = (name: string): string => `Limit orders are not available on ${name}: the app has no trusted CoW Protocol set up there, so they cannot be placed until it is.`;
const CHANGED = "The order changed after you saw it, so nothing was done. Ask the assistant to propose it again and review the new card.";
const READBACK_FAILED = "ETHPS could not read back a transaction your wallet sent, so it could not compare it with what you approved. Check it in your wallet's activity list.";
const CONTEXT_CHANGED = "The account or network in your wallet changed since you approved, so the remaining steps were stopped. Switch back, then ask the assistant to propose it again.";

/* ---- Helpers ---- */

function formatRaw(raw: bigint, decimals: number): string {
  const neg = raw < 0n;
  const v = neg ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const fraction = (v % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/** An estimate for messages (market quote, network fee): at most 6 decimals, never shown as 0 when positive. */
function approxRaw(raw: bigint, decimals: number): string {
  const [whole, fraction = ""] = formatRaw(raw, decimals).split(".");
  const kept = fraction.slice(0, 6).replace(/0+$/, "");
  if (!kept && whole === "0" && raw > 0n) return "less than 0.000001";
  return kept ? `${whole}.${kept}` : (whole as string);
}

function canonicalDecimal(text: string): string | null {
  const p = parseDecimal(text, 36);
  if (!p) return null;
  let num = p.num;
  let scale = p.scale;
  while (scale > 0 && num % 10n === 0n) {
    num /= 10n;
    scale -= 1;
  }
  return `${num}/${scale}`;
}

/** Every number the user typed, canonical ("2,500" and "2500.0" are the same value). */
export function numbersTypedBy(texts: readonly UserText[]): Set<string> {
  return numbersIn(texts.filter((t) => !t.pasted));
}

/** Every number in messages that contained pasted text (outside content: it needs the user's tick). */
export function numbersPastedBy(texts: readonly UserText[]): Set<string> {
  return numbersIn(texts.filter((t) => t.pasted));
}

function numbersIn(texts: readonly UserText[]): Set<string> {
  const out = new Set<string>();
  for (const t of texts) {
    // Thousands separators only in their usual 1,234,567 form; any other comma splits numbers.
    const clean = t.text.replace(/(?<=\d),(?=\d{3}(?!\d))/g, "");
    for (const m of clean.matchAll(/(?<![\w.])(\d+(?:\.\d+)?|\.\d+)(?![\w]|\.\d)/g)) {
      const raw = (m[1] as string).startsWith(".") ? `0${m[1]}` : (m[1] as string);
      const v = canonicalDecimal(raw);
      if (v) out.add(v);
    }
  }
  return out;
}

function digestOf(value: unknown): string {
  const canonical = JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
  return `sha256:${sha256(toUtf8Bytes(canonical)).slice(2)}`;
}

function newIdDefault(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return `lo_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const TERMINAL: readonly LimitState[] = ["done", "rejected_by_user", "failed", "cancelled", "expired"];

/* ---- Controller ---- */

export class LimitOrderController implements LimitOrderAgentPort {
  readonly #wallet: TransactionWallet;
  readonly #network: NetworkConfig;
  readonly #policy: SpendingPolicy;
  readonly #budget: LimitOrderBudget | undefined;
  readonly #tokens: TokenRegistry;
  readonly #cow: CowConfig;
  readonly #book: CowOrderBook;
  readonly #uniswap: UniswapConfig | undefined;
  readonly #userTexts: (() => readonly UserText[]) | "not_seen" | undefined;
  readonly #store: LimitStore;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #newId: () => string;
  readonly #ttl: number;
  readonly #poll: number;
  readonly #receiptTimeout: number;
  readonly #records = new Map<string, LimitRecord>();
  readonly #listeners = new Set<(r: LimitRecord) => void>();
  readonly #inFlight = new Set<string>();

  constructor(o: LimitOrderControllerOptions) {
    this.#wallet = o.wallet;
    this.#network = o.network;
    this.#policy = o.policy;
    this.#budget = o.budget;
    this.#tokens = o.tokens;
    this.#cow = o.cow;
    this.#book = o.orderBook;
    this.#uniswap = o.uniswap;
    this.#userTexts = o.userTexts;
    this.#store = o.store ?? new MemoryLimitStore();
    this.#now = o.now ?? (() => Date.now());
    this.#sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#newId = o.newId ?? newIdDefault;
    this.#ttl = o.proposalTtlMs ?? 10 * 60_000;
    this.#poll = o.pollIntervalMs ?? 2000;
    this.#receiptTimeout = o.receiptTimeoutMs ?? 180_000;
    let stored: readonly unknown[] = [];
    try {
      stored = this.#store.load();
    } catch {
      stored = [];
    }
    for (const raw of stored) {
      const copy = fromStored(raw);
      if (!copy) continue;
      // Restored cards are history only: one that was waiting can no longer be approved.
      if (copy.state === "awaiting_user_approval") copy.state = "expired";
      // Steps that were running when the page closed have an unknown outcome: stop them, say so.
      if (copy.state === "running") {
        copy.state = "failed";
        copy.error = {
          code: "INTERRUPTED",
          message: "The page closed while this was running, so its outcome is unknown. Check your wallet's activity list, then ask the assistant to list your limit orders.",
        };
      }
      this.#records.set(copy.id, copy);
    }
  }

  /** The agent's view: propose and read only. */
  agentPort(): LimitOrderAgentPort {
    return {
      proposeLimitOrder: (args) => this.proposeLimitOrder(args),
      listLimitOrders: () => this.listLimitOrders(),
      proposeCancelLimitOrder: (args) => this.proposeCancelLimitOrder(args),
      limitStatus: (proposalId) => {
        const r = this.#records.get(proposalId);
        return r ? this.summary(r) : null;
      },
    };
  }

  subscribe(listener: (r: LimitRecord) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  list(): LimitRecord[] {
    this.expireDue();
    return [...this.#records.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): LimitRecord {
    const r = this.#records.get(id);
    if (!r) throw new AccessLayerError("PROPOSAL_NOT_FOUND", "There is no such limit order card; it may be from before the page was reloaded. Ask the assistant again.");
    return r;
  }

  /** Waiting cards, oldest first. */
  waiting(): LimitRecord[] {
    return this.list().filter((r) => r.state === "awaiting_user_approval");
  }

  /** The user dismissed a waiting card. */
  dismiss(id: string): LimitRecord {
    const r = this.get(id);
    if (r.state !== "awaiting_user_approval") throw new AccessLayerError("INVALID_STATE", "This card is not waiting any more, so it cannot be dismissed. Close it instead.");
    r.state = "cancelled";
    this.#publish(r);
    return r;
  }

  /* ---- Proposing a limit order ---- */

  /** The agent's proposal: the amount and the price must be in the user's own messages. */
  proposeLimitOrder(raw: unknown): Promise<LimitProposeOutcome> {
    return this.#proposeLimitOrder(raw, "agent");
  }

  /**
   * The trusted page's form (Direct): the user typed every value into it, so the value-source check
   * is not needed. Never given to agents (see agentPort).
   */
  proposeLimitOrderFromUser(raw: unknown): Promise<LimitProposeOutcome> {
    return this.#proposeLimitOrder(raw, "user");
  }

  async #proposeLimitOrder(raw: unknown, by: "agent" | "user"): Promise<LimitProposeOutcome> {
    const parsed = LimitOrderArgsSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return {
        status: "invalid",
        error: {
          code: "INVALID_ARGUMENTS",
          message: `The limit order does not match the expected form. ${SET_BY_APP}`,
          details: parsed.error.issues.map((i) => argumentIssue(i)),
        },
      };
    }
    const a = parsed.data;
    const questions: string[] = [];
    const labels = () => ["ETH", this.#cow.wethLabel, ...this.#tokens.list().map((t) => t.symbol)].filter((v, i, all) => all.indexOf(v) === i).join(", ");
    if (!a.sellToken?.trim()) questions.push(`Which token should the order sell? Limit orders can use: ${labels()}.`);
    if (!a.buyToken?.trim()) questions.push(`Which token should the order buy? Limit orders can use: ${labels()}.`);
    if (!a.sellAmount?.trim()) questions.push("How much should the order sell?");
    const percentText = a.percentFromMarket?.trim();
    if (!a.limitPrice?.trim() && !percentText) {
      questions.push("At what price? Ask the user for the price they want, for example \"2500 USDC per ETH\" or \"5% above the market price\".");
    }
    if (questions.length) return { status: "needs_clarification", questions };
    if (a.limitPrice?.trim() && percentText) {
      return { status: "invalid", error: { code: "INVALID_ARGUMENTS", message: "Give either limitPrice or percentFromMarket, not both. Use the one the user wrote." } };
    }
    let fromMarket: { percent: string; direction: "above" | "below"; num: bigint; scale: number } | null = null;
    if (percentText) {
      const p = parseDecimal(percentText, 4);
      if (!a.marketDirection) {
        return { status: "needs_clarification", questions: ["Should the limit be above or below the market price? Ask the user, then set marketDirection."] };
      }
      if (!p || p.num > MAX_PERCENT_FROM_MARKET * 10n ** BigInt(p.scale)) {
        return {
          status: "invalid",
          error: { code: "INVALID_ARGUMENTS", message: `The percent from the market must be a plain number above 0 and at most ${MAX_PERCENT_FROM_MARKET}, such as "10" for 10%, as the user wrote it. Ask the user for the percent.` },
        };
      }
      fromMarket = { percent: percentText, direction: a.marketDirection, num: p.num, scale: p.scale };
    }

    if (a.chainId !== undefined && a.chainId !== this.#network.chainId) {
      return { status: "invalid", error: { code: "WRONG_NETWORK", message: `This app places limit orders on ${this.#network.name} only. Ask again without another network.` } };
    }

    const sell = this.#resolveAsset(a.sellToken as string, "sell");
    if ("error" in sell) return { status: "invalid", error: sell.error };
    const buy = this.#resolveAsset(a.buyToken as string, "buy");
    if ("error" in buy) return { status: "invalid", error: buy.error };
    if (sameAddress(sell.asset.address, buy.asset.address)) {
      return { status: "invalid", error: { code: "INVALID_ARGUMENTS", message: "The order would buy and sell the same token. Choose two different tokens." } };
    }

    const sellAmount = parseTokenAmount((a.sellAmount as string).trim(), sell.asset.decimals);
    if (sellAmount === null || sellAmount === 0n) {
      return {
        status: "invalid",
        error: { code: "INVALID_ARGUMENTS", message: `The amount to sell must be a plain number above zero with at most ${sell.asset.decimals} decimals, such as "0.1". Ask the user for the amount.` },
      };
    }
    // A percent from the market is worked out from the market quote below, once the account is known.
    let unit: PriceUnit = fromMarket ? "buy_per_sell" : (a.priceUnit ?? "buy_per_sell");
    let price = fromMarket ? fromMarket.percent : (a.limitPrice as string).trim();
    let buyAmount: bigint | null = fromMarket ? null : minBuyAmount(sellAmount, price, unit, { sell: sell.asset.decimals, buy: buy.asset.decimals });
    if (!fromMarket && buyAmount === null) {
      return { status: "invalid", error: { code: "INVALID_ARGUMENTS", message: "The limit price must be a plain number above zero, such as \"2500\". Ask the user for the price." } };
    }

    // The amount and the price must be the user's own: typed in this chat, or in text they pasted
    // (then the card asks them to tick each one, as transfers do). Anywhere else: refused.
    const pastedValues: ("amount" | "price")[] = [];
    // Values from the page's own form were typed into it by the user: nothing to check here.
    if (by === "agent" && this.#userTexts === "not_seen") pastedValues.push("amount", "price");
    else if (by === "agent" && typeof this.#userTexts === "function") {
      const texts = this.#userTexts();
      const typed = numbersTypedBy(texts);
      const pasted = numbersPastedBy(texts);
      const missing: string[] = [];
      const source = (field: "amount" | "price", value: string, label: string) => {
        const v = canonicalDecimal(value) ?? "";
        if (typed.has(v)) return;
        if (pasted.has(v)) pastedValues.push(field);
        else missing.push(label);
      };
      source("amount", a.sellAmount as string, `the amount (${a.sellAmount})`);
      source("price", price, fromMarket ? `the percent (${price}%)` : `the price (${price})`);
      if (missing.length) {
        return {
          status: "needs_clarification",
          questions: [
            `${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not written in digits anywhere in the user's messages in this chat. Ask the user to type the amount to sell and the limit price in digits, for example "0.001" and "29000"; numbers written as words do not count. Never work them out yourself. This is how the check is meant to work, not a fault.`,
          ],
        };
      }
    }

    const ctx = await this.#walletContext();
    if ("error" in ctx) return { status: "invalid", error: ctx.error };
    const chainSeconds = await this.#wallet.getLatestBlockTimestamp().catch(() => null);
    const nowSeconds = chainSeconds !== null ? Number(chainSeconds) : Math.floor(this.#now() / 1000);
    const expiry: CowExpiry = a.expiry ?? "week";
    const validTo = nowSeconds + COW_EXPIRY_SECONDS[expiry];

    // "10% above the market": the app's own Uniswap quote for this amount, never a number from the model.
    let quote: MarketQuote | null = null;
    if (fromMarket) {
      quote = this.#uniswap ? await bestQuoteOut(this.#wallet, this.#uniswap, { tokenIn: sell.asset.address, tokenOut: buy.asset.address }, sellAmount) : null;
      if (!quote) {
        return {
          status: "invalid",
          error: { code: "INVALID_ARGUMENTS", message: `Uniswap has no pool that can price ${sell.asset.symbol} to ${buy.asset.symbol} for this amount, so a limit relative to the market cannot be worked out. Ask the user for an exact price instead.` },
        };
      }
      buyAmount = buyFromMarket(quote.amount, fromMarket);
      if (buyAmount === null) {
        return { status: "invalid", error: { code: "INVALID_ARGUMENTS", message: "That percent below the market leaves nothing to receive. Ask the user for a smaller percent or an exact price." } };
      }
      unit = "buy_per_sell";
      price = ratioText(buyAmount, buy.asset.decimals, sellAmount, sell.asset.decimals);
    }
    if (buyAmount === null) {
      return { status: "invalid", error: { code: "INVALID_ARGUMENTS", message: "The limit price could not be worked out. Ask the user for the price they want, for example \"2500 USDC per ETH\"." } };
    }

    const order = buildSellOrder({ owner: ctx.account, sellToken: sell.asset.address, buyToken: buy.asset.address, sellAmount, buyAmount, validTo });
    const typedData = orderTypedData(order, cowDomain(this.#network.chainId, this.#cow.settlement));
    const uid = orderUid(typedDataDigest(typedData), ctx.account, validTo);

    // Online: balances, allowance, steps, market, fee.
    const checks: CheckResult[] = [];
    const warnings: string[] = [];
    const sellLabel = sell.asset.symbol;
    const cap = this.#capFor(sell.asset);
    checks.push(
      sellAmount <= cap
        ? c("limit_amount", "pass", `${formatRaw(sellAmount, sell.asset.decimals)} ${sellLabel} is within the limit of ${formatRaw(cap, sell.asset.decimals)} ${sellLabel} per order.`)
        : c("limit_amount", "fail", `This order sells ${formatRaw(sellAmount, sell.asset.decimals)} ${sellLabel}, above the limit of ${formatRaw(cap, sell.asset.decimals)} ${sellLabel} per order. Ask for a smaller amount.`),
    );

    const [ethBalance, tokenBalance, allowance] = await Promise.all([
      this.#wallet.getBalance(ctx.account).catch(() => null),
      this.#erc20(sell.asset.address, encodeBalanceOf(ctx.account)),
      this.#erc20(sell.asset.address, encodeAllowance(ctx.account, this.#cow.vaultRelayer as Address)),
    ]);
    // Open orders this app placed for the same token draw on the same balance and the same approval:
    // this order needs its own amount on top of theirs, or one of them could not be filled.
    const reserved = this.#reservedFor(sell.asset.address, ctx.account);
    const required = sellAmount + reserved;
    const reservedNote = reserved > 0n ? ` (this order plus ${formatRaw(reserved, sell.asset.decimals)} ${sellLabel} for your other open orders)` : "";
    let wrap = 0n;
    if (tokenBalance === null || allowance === null || ethBalance === null) {
      checks.push(c("limit_balance", "fail", "Could not read your balances from the network, so the order cannot be checked. Check your connection, then try again."));
    } else if (sell.asset.fromEth) {
      wrap = tokenBalance >= required ? 0n : required - tokenBalance;
      checks.push(
        ethBalance >= wrap
          ? c("limit_balance", "pass", wrap > 0n ? `${formatRaw(wrap, 18)} ETH will be wrapped first${reservedNote}; you have ${formatRaw(ethBalance, 18)} ETH.` : `You already hold enough ${sellLabel}${reservedNote}; nothing needs to be wrapped.`)
          : c("limit_balance", "fail", `Your account has ${formatRaw(ethBalance, 18)} ETH, but ${formatRaw(wrap, 18)} ETH must be wrapped${reservedNote}. Ask for a smaller amount or add ETH.`),
      );
    } else {
      checks.push(
        tokenBalance >= required
          ? c("limit_balance", "pass", `You hold ${formatRaw(tokenBalance, sell.asset.decimals)} ${sellLabel}, enough${reservedNote}.`)
          : c("limit_balance", "fail", `Your account has ${formatRaw(tokenBalance, sell.asset.decimals)} ${sellLabel}, but ${formatRaw(required, sell.asset.decimals)} is needed${reservedNote}. Ask for a smaller amount, add ${sellLabel}, or cancel another order.`),
      );
    }

    let approve = 0n;
    if (allowance !== null) {
      if (allowance < required) approve = required;
      checks.push(
        c(
          "limit_allowance",
          "pass",
          approve > 0n
            ? `CoW will be allowed to take exactly ${formatRaw(approve, sell.asset.decimals)} ${sellLabel}${reservedNote}.`
            : `CoW may already take ${formatRaw(allowance, sell.asset.decimals)} ${sellLabel}, enough for this order; no approval is needed.`,
        ),
      );
    }

    const calls: (BatchCall & { step: "wrap" | "approve" })[] = [];
    if (wrap > 0n) calls.push({ step: "wrap", to: this.#cow.weth as Address, value: wrap, data: encodeWethDeposit() });
    if (approve > 0n) calls.push({ step: "approve", to: sell.asset.address, value: 0n, data: encodeApprove(this.#cow.vaultRelayer as Address, approve) });

    // Network fee for the transactions (the signature is free).
    const gasEstimates: bigint[] = [];
    let feeWei: bigint | null = 0n;
    if (calls.length) {
      const gasPrice = await this.#wallet.getGasPrice().catch(() => null);
      for (const call of calls) {
        const g = await this.#wallet.estimateGas({ chainId: this.#network.chainId, from: ctx.account, to: call.to, value: call.value, data: call.data }).catch(() => null);
        // An approve after a wrap of the same token cannot fail for lack of balance; a fixed bound covers it.
        gasEstimates.push(g ?? 100_000n);
      }
      feeWei = gasPrice !== null ? gasEstimates.reduce((s, g) => s + g, 0n) * gasPrice : null;
      if (ethBalance !== null && feeWei !== null) {
        checks.push(
          ethBalance >= wrap + feeWei
            ? c("limit_fee", "pass", `The network fee for ${calls.length === 1 ? "this transaction" : "these transactions"} is about ${approxRaw(feeWei, 18)} ETH.`)
            : c("limit_fee", "fail", `Your account has ${formatRaw(ethBalance, 18)} ETH, but ${wrap > 0n ? `wrapping ${formatRaw(wrap, 18)} ETH plus ` : ""}the network fee of about ${approxRaw(feeWei, 18)} ETH needs more. Add ETH or ask for a smaller amount.`),
        );
      }
    }

    // The spending budgets (#108): the whole sell amount, as it may fill at once, plus the network fee.
    if (this.#budget) checks.push(...this.#budget.check(limitSpends(sell.asset, sellAmount, feeWei)));

    // Market and fair-price checks.
    const market = await this.#marketCheck(sell.asset, buy.asset, sellAmount, buyAmount, quote);
    checks.push(...market.checks);
    warnings.push(...market.warnings);

    const now = this.#now();
    const record: LimitOrderRecord = {
      id: this.#newId(),
      kind: "limit_order",
      state: "awaiting_user_approval",
      createdAt: now,
      expiresAt: now + this.#ttl,
      chainId: this.#network.chainId,
      from: ctx.account,
      digest: "",
      steps: [
        ...calls.map((call) => ({
          kind: call.step,
          label:
            call.step === "wrap"
              ? `Wrap ${formatRaw(call.value, 18)} ETH into ${this.#cow.wethLabel}`
              : `Allow CoW to use exactly ${formatRaw(approve, sell.asset.decimals)} ${sellLabel}`,
          status: "todo" as StepStatus,
        })),
        { kind: "sign", label: `Sign the order in your wallet (no network fee)`, status: "todo" },
        { kind: "submit", label: "Send the signed order to CoW's order book", status: "todo" },
      ],
      checks,
      warnings,
      ...(a.reason !== undefined ? { note: a.reason } : {}),
      sell: sell.asset,
      buy: buy.asset,
      sellAmountRaw: sellAmount.toString(),
      buyAmountRaw: buyAmount.toString(),
      limitPrice: price,
      priceUnit: unit,
      ...(fromMarket ? { fromMarket: { percent: fromMarket.percent, direction: fromMarket.direction } } : {}),
      expiry,
      validTo,
      wrapRaw: wrap.toString(),
      approveRaw: approve.toString(),
      marketBuyRaw: market.marketBuy !== null ? market.marketBuy.toString() : null,
      belowMarketBps: market.belowBps,
      needsBelowMarketTick: market.needsTick,
      pastedValues,
      typedData,
      uid,
      calls,
      gasEstimates: gasEstimates.map(String),
      feeEstimateWei: feeWei !== null ? feeWei.toString() : null,
    };
    (record as { digest: string }).digest = this.#limitDigest(record);

    if (hasFailure(checks)) {
      record.state = "failed";
      record.error = { code: "REVALIDATION_FAILED", message: "This limit order did not pass the checks, so no card was made. Fix what the checks say, then ask again.", details: checks.filter((x) => x.status === "fail").map((x) => x.message) };
      this.#records.set(record.id, record);
      this.#publish(record);
      return { status: "failed", checks, message: "The limit order did not pass the checks; nothing was proposed. Tell the user what failed (the check messages say how to fix it)." };
    }
    this.#records.set(record.id, record);
    this.#publish(record);
    return {
      status: "awaiting_user_approval",
      proposalId: record.id,
      summary: this.summary(record),
      message:
        pastedValues.length
          ? "The limit order is on a card for the user. Some values came from text the user pasted, so the user must tick them on the card before approving. One Approve click then runs every step; the user confirms each in your wallet. You cannot approve, sign or send it. Do not propose it again."
          : "The limit order is on a card for the user. One Approve click runs every step in order; the user confirms each in your wallet. You cannot approve, sign or send it. Do not propose it again.",
    };
  }

  /* ---- Approving and running ---- */

  /**
   * The user's Approve click on the card. `displayedDigest` is the digest the card showed; `ticks`
   * are the confirmations the user ticked. Runs every step in order and returns the final record.
   */
  async approve(id: string, displayedDigest: string, ticks: readonly LimitTick[] = []): Promise<LimitRecord> {
    const r = this.get(id);
    this.expireDue();
    if (r.state === "expired") throw new AccessLayerError("PROPOSAL_EXPIRED", "This card was not approved in time, so it expired and nothing was done. Ask the assistant to propose it again.");
    if (r.state !== "awaiting_user_approval") throw new AccessLayerError("INVALID_STATE", "This card is not waiting for approval any more, so nothing was done. Ask the assistant again if you still want it.");
    if (displayedDigest !== r.digest || this.#digestOf(r) !== r.digest) throw new AccessLayerError("APPROVAL_MISMATCH", CHANGED);
    if (r.kind === "limit_order" && r.pastedValues?.some((f) => !ticks.includes(f === "amount" ? "pasted_amount" : "pasted_price"))) {
      throw new AccessLayerError("CONFIRMATION_REQUIRED", "The amount or the price came from text you pasted. Tick each one on the card to confirm it is what you want, then approve.");
    }
    if (r.kind === "limit_order" && r.needsBelowMarketTick && !ticks.includes("below_market")) {
      throw new AccessLayerError("CONFIRMATION_REQUIRED", "This order sells below the market price and would fill at once. Tick the box on the card to confirm you want that, then approve.");
    }
    if (this.#inFlight.has(id)) throw new AccessLayerError("DUPLICATE_EXECUTION", "This card is already running. Wait for it to finish.");
    this.#inFlight.add(id);
    r.state = "running";
    delete r.error;
    this.#publish(r);
    try {
      if (r.kind === "limit_order") await this.#runLimitOrder(r);
      else if (r.kind === "cancel_order") await this.#runCancel(r);
      else await this.#runCleanup(r);
    } catch (err) {
      this.#failRecord(r, err);
    } finally {
      this.#inFlight.delete(id);
      this.#publish(r);
    }
    return r;
  }

  async #runLimitOrder(r: LimitOrderRecord): Promise<void> {
    // 1. Last checks before anything is sent.
    const ctx = await this.#walletContext();
    if ("error" in ctx) throw new AccessLayerError(ctx.error.code, ctx.error.message);
    if (!sameAddress(ctx.account, r.from)) throw new AccessLayerError("REVALIDATION_FAILED", CONTEXT_CHANGED);
    await this.#assertStillValid(r);
    const sellAmount = BigInt(r.sellAmountRaw);
    const market = await this.#marketCheck(r.sell, r.buy, sellAmount, BigInt(r.buyAmountRaw));
    const marketFail = market.checks.filter((x) => x.status === "fail");
    if (marketFail.length) throw new AccessLayerError("REVALIDATION_FAILED", "The market check failed just before sending, so nothing was done.", marketFail.map((x) => x.message));
    if (market.needsTick && !r.needsBelowMarketTick) {
      throw new AccessLayerError("REVALIDATION_FAILED", "The market moved: this order would now sell below the market price and fill at once, so nothing was done. Ask the assistant to propose it again and review the new card.");
    }

    // 2. Which transactions are still needed. Fewer than approved is fine (already done elsewhere); more is not.
    const [tokenBalance, allowance] = await Promise.all([
      this.#erc20(r.sell.address, encodeBalanceOf(r.from)),
      this.#erc20(r.sell.address, encodeAllowance(r.from, this.#cow.vaultRelayer as Address)),
    ]);
    if (tokenBalance === null || allowance === null) throw new AccessLayerError("RPC_ERROR", "Could not read your balances from the network just before sending, so nothing was done. Check your connection, then try again.");
    const required = sellAmount + this.#reservedFor(r.sell.address, r.from, r.id);
    const approvedWrap = BigInt(r.calls.find((x) => x.step === "wrap")?.value ?? 0n);
    const needWrap = r.sell.fromEth && tokenBalance < required;
    const needApprove = allowance < required;
    if (
      (needWrap && (approvedWrap === 0n || tokenBalance + approvedWrap < required)) ||
      (needApprove && (!r.calls.some((x) => x.step === "approve") || BigInt(r.approveRaw) < required))
    ) {
      throw new AccessLayerError("REVALIDATION_FAILED", "Your balance or approval changed since the card was made, so the approved steps are no longer enough and nothing was done. Ask the assistant to propose the order again.");
    }
    if (!r.sell.fromEth && tokenBalance < required) {
      throw new AccessLayerError("REVALIDATION_FAILED", `Your ${r.sell.symbol} balance dropped below ${formatRaw(required, r.sell.decimals)} since the card was made, so nothing was done. Add ${r.sell.symbol} or ask for a smaller order.`);
    }
    // The spending budgets (#108), counted and recorded in one step before anything is sent.
    if (this.#budget) {
      const over = this.#budget.reserve([{ id: budgetId(r.id), spends: limitSpends(r.sell, sellAmount, r.feeEstimateWei !== null ? BigInt(r.feeEstimateWei) : null) }]);
      if (over !== null) throw new AccessLayerError("REVALIDATION_FAILED", "A last check failed just before sending, so nothing was done.", [over]);
    }
    const calls = r.calls.filter((x) => (x.step === "wrap" ? needWrap : needApprove));
    for (const step of r.steps) {
      if ((step.kind === "wrap" && !needWrap) || (step.kind === "approve" && !needApprove)) step.status = "skipped";
    }

    // 3. The transactions: one MetaMask confirmation when the wallet can batch, else one each.
    if (calls.length) {
      await this.#sendCallsInOrder(r, calls);
      // Read back what the chain now says, independent of the wallet's answer.
      const [after, approvedNow] = await Promise.all([
        this.#erc20(r.sell.address, encodeBalanceOf(r.from)),
        this.#erc20(r.sell.address, encodeAllowance(r.from, this.#cow.vaultRelayer as Address)),
      ]);
      if (after === null || approvedNow === null || after < required || approvedNow < required) {
        throw new AccessLayerError(
          "REVALIDATION_FAILED",
          `The transactions went through, but your ${r.sell.symbol} balance or CoW's approval is not what the order needs, so the order was not signed. Check your balances; you can undo what was done from the card.`,
        );
      }
    }

    // 4. The signature. The card showed exactly this typed data; MetaMask shows it again.
    const ctx2 = await this.#walletContext();
    if ("error" in ctx2 || !sameAddress(ctx2.account, r.from)) throw new AccessLayerError("REVALIDATION_FAILED", CONTEXT_CHANGED);
    await this.#assertStillValid(r);
    const signStep = this.#step(r, "sign");
    signStep.status = "current";
    this.#publish(r);
    const signature = await this.#signTypedData(r.from, r.typedData);
    signStep.status = "done";
    this.#publish(r);

    // 5. Send to CoW and check the order ID it gives back.
    const submit = this.#step(r, "submit");
    submit.status = "current";
    this.#publish(r);
    const message = r.typedData.message as Record<string, string | number | boolean>;
    const returned = await this.#book.postOrder({
      sellToken: message.sellToken as Address,
      buyToken: message.buyToken as Address,
      receiver: message.receiver as Address,
      sellAmount: message.sellAmount as string,
      buyAmount: message.buyAmount as string,
      validTo: message.validTo as number,
      appData: COW_APP_DATA,
      appDataHash: COW_APP_DATA_HASH as Hex,
      feeAmount: "0",
      kind: "sell",
      partiallyFillable: false,
      sellTokenBalance: "erc20",
      buyTokenBalance: "erc20",
      signingScheme: "eip712",
      signature,
      from: r.from,
    });
    if (returned.toLowerCase() !== r.uid.toLowerCase()) {
      submit.status = "failed";
      r.order = { uid: returned, status: "open", note: "CoW gave this order a different ID than the one you signed." };
      throw new AccessLayerError(
        "ORDER_MISMATCH",
        "CoW's order book reported a different order than the one you signed. Do not rely on it: ask the assistant to list your limit orders and cancel anything you do not recognise.",
      );
    }
    submit.status = "done";
    r.state = "done";
    r.order = { uid: r.uid, status: "open", note: "Waiting for the market to reach your price.", checkedAt: this.#now() };
    r.placedBlock = (await this.#wallet.getBlockNumber().catch(() => 0n)).toString();
    delete r.leftovers;
    this.#publish(r);
    // Read the order back: CoW must hold exactly what was signed.
    await this.#compareWithBook(r).catch(() => undefined);
  }

  /** Wrap and approve: one batch when possible, else in order; each receipt checked on the user's own connection. */
  async #sendCallsInOrder(r: LimitOrderRecord, calls: readonly (BatchCall & { step: "wrap" | "approve" })[]): Promise<void> {
    const support = calls.length > 1 ? await batchSupport(this.#wallet, this.#network, r.from) : "none";
    if (support !== "none") {
      for (const s of r.steps) if (s.kind === "wrap" || s.kind === "approve") if (s.status !== "skipped") Object.assign(s, { status: "current", batched: true });
      this.#publish(r);
      let callsId: string;
      try {
        callsId = await this.#wallet.sendCalls!({ from: r.from, chainId: r.chainId, calls: calls.map(({ to, value, data }) => ({ to, value, data })) });
      } catch (err) {
        const info = toErrorInfo(err);
        if (info.code !== "BATCH_NOT_SUPPORTED" && info.code !== "BATCH_UPGRADE_REJECTED" && info.code !== "BATCH_TOO_LARGE") throw err;
        // Nothing was sent: fall back to one confirmation each.
        for (const s of r.steps) if (s.batched) Object.assign(s, { status: "todo", batched: false });
        r.warnings.push("Your wallet could not send the wrap and the approval together, so it asks for each one separately.");
        return this.#sendSequential(r, calls);
      }
      const hash = await this.#followBatch(callsId);
      for (const s of r.steps) if (s.batched) s.txHash = hash;
      this.#publish(r);
      const receipt = await this.#waitReceipt(hash);
      if (receipt.status !== "success") {
        for (const s of r.steps) if (s.batched) s.status = "failed";
        throw new AccessLayerError("RPC_ERROR", "The wrap and approval transaction failed on the network, so nothing was changed except the network fee. Check your balances, then ask the assistant to propose the order again.");
      }
      const observed = await this.#wallet.getTransaction(hash).catch(() => null);
      if (observed) {
        const mismatches = batchMismatches(observed, {
          from: r.from,
          chainId: r.chainId,
          calls: calls.map(({ to, value, data }) => ({ to, value, data })),
          delegator: DELEGATION_FRAMEWORK[this.#network.key]?.statelessDelegator as Address | undefined,
        });
        if (mismatches.length) {
          throw new AccessLayerError("BATCH_MISMATCH", `Your wallet sent a transaction that differs from what you approved (${mismatches.join(", ")}), so the order was not signed. Open your wallet's activity list and check it.`);
        }
      } else {
        r.warnings.push("ETHPS could not read back the transaction your wallet sent; the balances were checked instead.");
      }
      for (const s of r.steps) if (s.batched) s.status = "done";
      this.#recordLeftovers(r, calls);
      this.#publish(r);
      return;
    }
    return this.#sendSequential(r, calls);
  }

  async #sendSequential(r: LimitOrderRecord, calls: readonly (BatchCall & { step: "wrap" | "approve" })[]): Promise<void> {
    const done: (BatchCall & { step: "wrap" | "approve" })[] = [];
    for (const call of calls) {
      const step = this.#step(r, call.step);
      const ctx = await this.#walletContext();
      if ("error" in ctx || !sameAddress(ctx.account, r.from)) throw new AccessLayerError("REVALIDATION_FAILED", CONTEXT_CHANGED);
      step.status = "current";
      this.#publish(r);
      const hash = await this.#sendOne(r, call);
      step.txHash = hash;
      this.#publish(r);
      const receipt = await this.#waitReceipt(hash);
      if (receipt.status !== "success") {
        step.status = "failed";
        this.#recordLeftovers(r, done);
        throw new AccessLayerError(
          "RPC_ERROR",
          `The ${call.step === "wrap" ? "wrap" : "approval"} transaction failed on the network, so the order was not signed. Only the network fee was paid; check your balances, then ask the assistant again.`,
        );
      }
      step.status = "done";
      done.push(call);
      this.#recordLeftovers(r, done);
      this.#publish(r);
    }
  }

  /** One transaction; the broadcast is compared with what was approved. */
  async #sendOne(r: LimitRecord, call: BatchCall): Promise<Hex> {
    const from = r.from;
    const tx: UnsignedTransaction = { chainId: this.#network.chainId, from, to: call.to, value: call.value, data: call.data };
    const hash = await this.#wallet.sendTransaction(tx);
    const observed = await this.#wallet.getTransaction(hash).catch(() => null);
    if (observed) {
      const same = sameAddress(observed.from, from) && sameAddress(observed.to, call.to) && observed.value === call.value && observed.data.toLowerCase() === call.data.toLowerCase();
      if (!same) {
        throw new AccessLayerError("APPROVAL_MISMATCH", "Your wallet sent a transaction that differs from what you approved, so nothing more was done. Open your wallet's activity list and check it.");
      }
    } else {
      r.warnings.push(READBACK_FAILED);
    }
    return hash;
  }

  #recordLeftovers(r: LimitOrderRecord, done: readonly { step: "wrap" | "approve"; value: bigint }[]): void {
    const wrapped = done.find((x) => x.step === "wrap")?.value ?? 0n;
    const approved = done.some((x) => x.step === "approve") ? BigInt(r.approveRaw) : 0n;
    r.leftovers = { wrappedRaw: wrapped.toString(), approvedRaw: approved.toString() };
  }

  async #signTypedData(from: Address, typedData: TypedDataPayload): Promise<Hex> {
    if (!this.#wallet.signTypedData) {
      throw new AccessLayerError("UNSUPPORTED_METHOD", "This wallet cannot sign orders, so nothing was signed. Connect a wallet that can sign orders, then try again.");
    }
    const signature = await this.#wallet.signTypedData({ from, typedData });
    if (!sameAddress(recoverTypedDataSigner(typedData, signature), from)) {
      throw new AccessLayerError("SIGNATURE_MISMATCH", "Your wallet returned a signature that does not match the order shown, so nothing was sent to CoW. Check the account selected in your wallet, then try again.");
    }
    return signature;
  }

  async #assertStillValid(r: LimitOrderRecord): Promise<void> {
    const chainSeconds = await this.#wallet.getLatestBlockTimestamp().catch(() => null);
    const now = chainSeconds !== null ? Number(chainSeconds) : Math.floor(this.#now() / 1000);
    if (r.validTo - now < MIN_REMAINING_VALIDITY_SECONDS) {
      throw new AccessLayerError("PROPOSAL_EXPIRED", "The order would expire too soon after being placed, so nothing more was done. Ask the assistant to propose it again.");
    }
  }

  /* ---- Cancelling ---- */

  async proposeCancelLimitOrder(raw: unknown): Promise<LimitProposeOutcome> {
    const parsed = CancelArgsSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return { status: "invalid", error: { code: "INVALID_ARGUMENTS", message: "Give the orderId from list_limit_orders, and mode \"free\" or \"onchain\"." } };
    }
    const ctx = await this.#walletContext();
    if ("error" in ctx) return { status: "invalid", error: ctx.error };
    const id = parsed.data.orderId.trim();
    const local = [...this.#records.values()].find((x): x is LimitOrderRecord => x.kind === "limit_order" && (x.id === id || sameAddress(x.uid, id)));
    const uid = (local?.uid ?? id).toLowerCase() as Hex;
    const parts = parseOrderUid(uid);
    if (!parts) return { status: "invalid", error: { code: "INVALID_ARGUMENTS", message: "That is not a limit order ID. Call list_limit_orders and use an orderId from it." } };
    if (!sameAddress(parts.owner, ctx.account)) {
      return { status: "invalid", error: { code: "ORDER_NOT_FOUND", message: "That limit order belongs to another account, so it cannot be cancelled from here. Select its owner in your wallet first." } };
    }
    const status = await this.#statusOf(uid, local);
    if (status.status !== "open") {
      return { status: "invalid", error: { code: "ORDER_NOT_CANCELLABLE", message: `That limit order is already ${status.status === "settling" ? "being filled" : status.status}, so it cannot be cancelled. Nothing needs to be done.` } };
    }
    const api = status.api;
    const sellInfo = api ? this.#describeAsset(api.sellToken) : local?.sell;
    const buyInfo = api ? this.#describeAsset(api.buyToken) : local?.buy;
    const sellRaw = api?.sellAmount ?? (local ? BigInt(local.sellAmountRaw) : 0n);
    const buyRaw = api?.buyAmount ?? (local ? BigInt(local.buyAmountRaw) : 0n);
    const orderSummary =
      sellInfo && buyInfo
        ? `Sell ${formatRaw(sellRaw, sellInfo.decimals)} ${sellInfo.symbol} for at least ${formatRaw(buyRaw, buyInfo.decimals)} ${buyInfo.symbol}`
        : "A limit order of this account";
    const mode = parsed.data.mode ?? "free";
    const now = this.#now();
    const domain = cowDomain(this.#network.chainId, this.#cow.settlement);
    const base = {
      id: this.#newId(),
      kind: "cancel_order" as const,
      state: "awaiting_user_approval" as LimitState,
      createdAt: now,
      expiresAt: now + this.#ttl,
      chainId: this.#network.chainId,
      from: ctx.account,
      digest: "",
      checks: [c("limit_order_open", "pass", "The order is still open on CoW and on-chain.")],
      warnings: [] as string[],
      ...(parsed.data.reason !== undefined ? { note: parsed.data.reason } : {}),
      mode,
      uid,
      orderSummary,
    };
    let record: CancelRecord;
    if (mode === "free") {
      record = {
        ...base,
        steps: [
          { kind: "cancel_sign", label: "Sign the cancellation in your wallet (no network fee)", status: "todo" },
          { kind: "cancel_send", label: "Send it to CoW's order book", status: "todo" },
        ],
        typedData: cancellationTypedData([uid], domain),
      };
      record.warnings.push("A free cancellation is a request to CoW: an order that is already being filled may still go through. The on-chain cancellation is final but costs a network fee.");
    } else {
      const call: BatchCall = { to: this.#cow.settlement as Address, value: 0n, data: encodeInvalidateOrder(uid) };
      record = { ...base, steps: [{ kind: "invalidate", label: "Cancel the order on-chain (costs a network fee)", status: "todo" }], call };
    }
    (record as { digest: string }).digest = this.#digestOf(record);
    this.#records.set(record.id, record);
    this.#publish(record);
    return {
      status: "awaiting_user_approval",
      proposalId: record.id,
      summary: this.summary(record),
      message: "The cancellation is on a card for the user. Only the user can approve it, then confirm in your wallet. Do not propose it again.",
    };
  }

  async #runCancel(r: CancelRecord): Promise<void> {
    const ctx = await this.#walletContext();
    if ("error" in ctx) throw new AccessLayerError(ctx.error.code, ctx.error.message);
    if (!sameAddress(ctx.account, r.from)) throw new AccessLayerError("REVALIDATION_FAILED", CONTEXT_CHANGED);
    const local = this.#orderRecordByUid(r.uid);
    const before = await this.#statusOf(r.uid, local);
    if (before.status !== "open") {
      throw new AccessLayerError("ORDER_NOT_CANCELLABLE", `The order is already ${before.status === "settling" ? "being filled" : before.status}, so it was not cancelled. Ask the assistant to list your limit orders to see where it stands.`);
    }
    if (r.mode === "free") {
      const sign = this.#step(r, "cancel_sign");
      sign.status = "current";
      this.#publish(r);
      const signature = await this.#signTypedData(r.from, r.typedData as TypedDataPayload);
      sign.status = "done";
      const send = this.#step(r, "cancel_send");
      send.status = "current";
      this.#publish(r);
      await this.#book.cancelOrders({ orderUids: [r.uid], signature });
      send.status = "done";
    } else {
      const step = this.#step(r, "invalidate");
      step.status = "current";
      this.#publish(r);
      const hash = await this.#sendOne(r, r.call as BatchCall);
      step.txHash = hash;
      this.#publish(r);
      const receipt = await this.#waitReceipt(hash);
      if (receipt.status !== "success") {
        step.status = "failed";
        throw new AccessLayerError("RPC_ERROR", "The cancellation transaction failed on the network, so the order may still be open. Only the network fee was paid; ask the assistant to list your limit orders.");
      }
      step.status = "done";
    }
    r.state = "done";
    if (local) await this.refreshOrder(local.id).catch(() => undefined);
    const after = await this.#statusOf(r.uid, local);
    if (after.status !== "cancelled") {
      r.warnings.push(
        after.status === "filled"
          ? "The order was filled before the cancellation took effect."
          : "CoW or the chain does not show the order as cancelled yet. Ask the assistant to list your limit orders in a minute.",
      );
    }
  }

  /* ---- Undoing leftovers ---- */

  /** From the card of an order that stopped after wrapping or approving: one-step undo cards. */
  proposeCleanup(forId: string, kind: "unwrap" | "revoke"): LimitRecord {
    const order = this.get(forId);
    if (order.kind !== "limit_order" || !order.leftovers) throw new AccessLayerError("INVALID_STATE", "There is nothing left to undo for this order. Close the card.");
    const amount = BigInt(kind === "unwrap" ? order.leftovers.wrappedRaw : order.leftovers.approvedRaw);
    if (amount === 0n) throw new AccessLayerError("INVALID_STATE", "There is nothing left to undo for this order. Close the card.");
    const token: LimitAsset = kind === "unwrap" ? { address: this.#cow.weth as Address, symbol: this.#cow.wethLabel, decimals: 18, fromEth: true } : order.sell;
    const call: BatchCall =
      kind === "unwrap"
        ? { to: this.#cow.weth as Address, value: 0n, data: encodeWethWithdraw(amount) }
        : { to: order.sell.address, value: 0n, data: encodeApprove(this.#cow.vaultRelayer as Address, 0n) };
    const now = this.#now();
    const record: CleanupRecord = {
      id: this.#newId(),
      kind,
      state: "awaiting_user_approval",
      createdAt: now,
      expiresAt: now + this.#ttl,
      chainId: this.#network.chainId,
      from: order.from,
      digest: "",
      steps: [
        {
          kind,
          label: kind === "unwrap" ? `Unwrap ${formatRaw(amount, 18)} ${this.#cow.wethLabel} back into ETH` : `Remove CoW's approval for ${order.sell.symbol}`,
          status: "todo",
        },
      ],
      checks: [],
      warnings: kind === "revoke" && this.#reservedFor(order.sell.address, order.from, order.id) > 0n ? ["Your other open orders for this token also use this approval; they cannot be filled after it is removed."] : [],
      forId,
      token,
      amountRaw: amount.toString(),
      call,
    };
    (record as { digest: string }).digest = this.#digestOf(record);
    this.#records.set(record.id, record);
    this.#publish(record);
    return record;
  }

  async #runCleanup(r: CleanupRecord): Promise<void> {
    const ctx = await this.#walletContext();
    if ("error" in ctx) throw new AccessLayerError(ctx.error.code, ctx.error.message);
    if (!sameAddress(ctx.account, r.from)) throw new AccessLayerError("REVALIDATION_FAILED", CONTEXT_CHANGED);
    if (r.kind === "unwrap") {
      const balance = await this.#erc20(this.#cow.weth as Address, encodeBalanceOf(r.from));
      if (balance === null || balance < BigInt(r.amountRaw)) {
        throw new AccessLayerError("REVALIDATION_FAILED", `Your ${this.#cow.wethLabel} balance is below ${formatRaw(BigInt(r.amountRaw), 18)}, so nothing was unwrapped. Check your balances.`);
      }
    }
    const step = r.steps[0] as LimitStep;
    step.status = "current";
    this.#publish(r);
    const hash = await this.#sendOne(r, r.call);
    step.txHash = hash;
    this.#publish(r);
    const receipt = await this.#waitReceipt(hash);
    if (receipt.status !== "success") {
      step.status = "failed";
      throw new AccessLayerError("RPC_ERROR", `The ${r.kind === "unwrap" ? "unwrap" : "approval removal"} transaction failed on the network. Only the network fee was paid; check your balances, then try again.`);
    }
    step.status = "done";
    r.state = "done";
    const order = this.#records.get(r.forId);
    if (order?.kind === "limit_order" && order.leftovers) {
      if (r.kind === "unwrap") order.leftovers.wrappedRaw = "0";
      else order.leftovers.approvedRaw = "0";
      this.#publish(order);
    }
  }

  /* ---- Order status ---- */

  /** Status of one placed order: CoW's word, checked against the settlement contract. */
  async refreshOrder(id: string): Promise<LimitOrderRecord> {
    const r = this.get(id);
    if (r.kind !== "limit_order" || !r.order) throw new AccessLayerError("INVALID_STATE", "This card has no placed order to check. Ask the assistant to list your limit orders.");
    const s = await this.#statusOf(r.uid, r);
    r.order = { ...r.order, ...s.tracking, checkedAt: this.#now() };
    this.#publish(r);
    return r;
  }

  /** Refreshes every placed order that is not final yet. */
  async refreshOpenOrders(): Promise<void> {
    for (const r of this.#records.values()) {
      if (r.kind === "limit_order" && r.order && (r.order.status === "open" || r.order.status === "settling")) {
        await this.refreshOrder(r.id).catch(() => undefined);
      }
    }
  }

  async listLimitOrders(): Promise<Record<string, unknown>> {
    const ctx = await this.#walletContext();
    if ("error" in ctx) throw new AccessLayerError(ctx.error.code, ctx.error.message);
    const remote = await this.#book.listOrders(ctx.account, 50);
    const orders: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (const api of remote) {
      // Only this account's own sell orders, on this app's settlement contract's chain.
      if (!sameAddress(api.owner, ctx.account)) continue;
      const parts = parseOrderUid(api.uid);
      if (!parts || !sameAddress(parts.owner, ctx.account)) continue;
      seen.add(api.uid.toLowerCase());
      const local = this.#orderRecordByUid(api.uid);
      const s = orders.length < 20 ? await this.#statusOf(api.uid, local, api) : { status: this.#apiOnlyStatus(api), tracking: {} as Partial<OrderTracking>, api };
      orders.push(this.#orderSummary(api.uid, api, local, s.status, s.tracking));
      if (local?.order) {
        local.order = { ...local.order, ...s.tracking, checkedAt: this.#now() };
        this.#publish(local);
      }
    }
    for (const r of this.#records.values()) {
      if (r.kind !== "limit_order" || !r.order || seen.has(r.uid.toLowerCase()) || !sameAddress(r.from, ctx.account)) continue;
      const s = await this.#statusOf(r.uid, r);
      orders.push(this.#orderSummary(r.uid, null, r, s.status, s.tracking));
    }
    return {
      account: ctx.account,
      network: this.#network.name,
      orders,
      note: "Status comes from CoW and is checked against the settlement contract on-chain. Use orderId with propose_cancel_limit_order.",
    };
  }

  #apiOnlyStatus(api: CowApiOrder): OrderStatus {
    if (api.status === "fulfilled") return "settling";
    if (api.status === "cancelled") return "cancelled";
    if (api.status === "expired") return "expired";
    return api.validTo * 1000 < this.#now() ? "expired" : "open";
  }

  async #statusOf(
    uid: Hex,
    local?: LimitOrderRecord,
    knownApi?: CowApiOrder,
  ): Promise<{ status: OrderStatus; tracking: Partial<OrderTracking>; api: CowApiOrder | null }> {
    let bookUnreachable = false;
    const api =
      knownApi ??
      (await this.#book.getOrder(uid).catch(() => {
        bookUnreachable = true;
        return null;
      }));
    const filledRaw = await this.#wallet
      .call({ to: this.#cow.settlement as Address, data: encodeFilledAmount(uid) })
      .then((d) => decodeUint256(d, "filledAmount"))
      .catch(() => null);
    const sellAmount = api?.sellAmount ?? (local ? BigInt(local.sellAmountRaw) : null);
    const validTo = parseOrderUid(uid)?.validTo ?? 0;
    const chainSeconds = await this.#wallet.getLatestBlockTimestamp().catch(() => null);
    const nowSeconds = chainSeconds !== null ? Number(chainSeconds) : Math.floor(this.#now() / 1000);
    const tracking: Partial<OrderTracking> = { apiDisagrees: false, bookUnreachable };
    let status: OrderStatus;
    if (filledRaw === INVALIDATED_FILLED_AMOUNT) {
      status = "cancelled";
      tracking.note = "Cancelled on-chain.";
      if (api && api.status !== "cancelled") tracking.apiDisagrees = true;
    } else if (filledRaw !== null && sellAmount !== null && filledRaw >= sellAmount && filledRaw > 0n) {
      status = "filled";
      const bought = await this.#boughtFromChain(uid, local);
      if (bought !== null) {
        tracking.boughtRaw = bought.toString();
        tracking.boughtVerified = true;
      } else if (api) {
        tracking.boughtRaw = api.executedBuyAmount.toString();
        tracking.boughtVerified = false;
      }
      tracking.note = "Filled; the settlement contract confirms it.";
      if (api && api.status !== "fulfilled") tracking.apiDisagrees = true;
    } else if (api?.status === "fulfilled") {
      status = "settling";
      tracking.apiDisagrees = true;
      tracking.note = "CoW reports it filled, but the chain does not show it yet.";
    } else if (api?.status === "cancelled") {
      status = "cancelled";
      tracking.note = "Cancelled at CoW (free cancellation).";
    } else if (nowSeconds > validTo || api?.status === "expired") {
      status = "expired";
      tracking.note = "Expired without being filled.";
    } else {
      status = "open";
      tracking.note = api
        ? "Open: waiting for the market to reach your price."
        : bookUnreachable
          ? "Open on-chain; CoW's order book could not be reached just now."
          : "Open on-chain, but CoW's order book does not list it; it may not be offered to solvers.";
    }
    tracking.status = status;
    return { status, tracking, api };
  }

  /** The Trade event for this order, when the RPC can search back far enough. */
  async #boughtFromChain(uid: Hex, local?: LimitOrderRecord): Promise<bigint | null> {
    const owner = parseOrderUid(uid)?.owner;
    if (!owner) return null;
    try {
      const latest = await this.#wallet.getBlockNumber();
      const from = local?.placedBlock ? BigInt(local.placedBlock) : latest > 10_000n ? latest - 10_000n : 0n;
      const logs = await this.#wallet.getLogs({ address: this.#cow.settlement as Address, topics: [TRADE_EVENT_TOPIC, addressTopic(owner)], fromBlock: from, toBlock: latest });
      for (const log of logs) {
        const t = decodeTradeLog(log);
        if (t && t.orderUid === uid.toLowerCase() && sameAddress(t.owner, owner)) return t.buyAmount;
      }
    } catch {
      return null;
    }
    return null;
  }

  /** CoW must hold exactly the order the user signed. */
  async #compareWithBook(r: LimitOrderRecord): Promise<void> {
    const api = await this.#book.getOrder(r.uid);
    if (!api) return;
    const m = r.typedData.message as Record<string, string | number | boolean>;
    const same =
      sameAddress(api.owner, r.from) &&
      sameAddress(api.sellToken, m.sellToken as string) &&
      sameAddress(api.buyToken, m.buyToken as string) &&
      (api.receiver === null || sameAddress(api.receiver, r.from)) &&
      api.sellAmount === BigInt(r.sellAmountRaw) &&
      api.buyAmount === BigInt(r.buyAmountRaw) &&
      api.validTo === r.validTo &&
      api.kind === "sell" &&
      !api.partiallyFillable;
    if (!same) {
      r.warnings.push("CoW's order book shows this order with different details than you signed. Cancel it from the card and ask the assistant to place it again.");
      if (r.order) r.order.apiDisagrees = true;
      this.#publish(r);
    }
  }

  /* ---- Summaries (for the agent and the card) ---- */

  /**
   * What the agent learns about a card. Amounts and tokens are separate fields; `warnings` are the
   * app's own sentences.
   */
  summary(r: LimitRecord): Record<string, unknown> {
    if (r.kind === "limit_order") {
      const sell = BigInt(r.sellAmountRaw);
      const buy = BigInt(r.buyAmountRaw);
      return {
        proposalId: r.id,
        kind: "limit_order",
        state: r.state,
        sellAmount: formatRaw(sell, r.sell.decimals),
        sellToken: r.sell.fromEth ? "ETH" : r.sell.symbol,
        minimumReceive: formatRaw(buy, r.buy.decimals),
        buyToken: r.buy.symbol,
        limitPrice: r.limitPrice,
        priceUnit: r.priceUnit,
        ...(r.fromMarket ? { percentFromMarket: r.fromMarket.percent, marketDirection: r.fromMarket.direction } : {}),
        pricePerSellToken: ratioText(buy, r.buy.decimals, sell, r.sell.decimals),
        marketReceive: r.marketBuyRaw !== null ? formatRaw(BigInt(r.marketBuyRaw), r.buy.decimals) : null,
        belowMarket: r.needsBelowMarketTick,
        confirmOnCard: [...(r.pastedValues ?? []).map((f) => `${f}_from_pasted_text`), ...(r.needsBelowMarketTick ? ["below_market"] : [])],
        expires: new Date(r.validTo * 1000).toISOString(),
        steps: r.steps.map((s) => s.kind),
        ...(r.order ? { orderId: r.order.uid, orderStatus: r.order.status } : {}),
        warnings: r.warnings,
      };
    }
    if (r.kind === "cancel_order") {
      return { proposalId: r.id, kind: "cancel_limit_order", state: r.state, mode: r.mode, orderId: r.uid, warnings: r.warnings };
    }
    return { proposalId: r.id, kind: r.kind, state: r.state, amount: formatRaw(BigInt(r.amountRaw), r.token.decimals), token: r.token.symbol };
  }

  #orderSummary(uid: Hex, api: CowApiOrder | null, local: LimitOrderRecord | undefined, status: OrderStatus, tracking: Partial<OrderTracking>): Record<string, unknown> {
    const sell = api ? this.#describeAsset(api.sellToken) : local?.sell;
    const buy = api ? this.#describeAsset(api.buyToken) : local?.buy;
    const sellRaw = api?.sellAmount ?? (local ? BigInt(local.sellAmountRaw) : 0n);
    const buyRaw = api?.buyAmount ?? (local ? BigInt(local.buyAmountRaw) : 0n);
    const validTo = parseOrderUid(uid)?.validTo ?? 0;
    return {
      orderId: uid,
      status,
      sellAmount: sell ? formatRaw(sellRaw, sell.decimals) : null,
      sellToken: sell?.symbol ?? null,
      sellTokenListed: sell ? !sell.symbol.startsWith("unlisted") : false,
      minimumReceive: buy ? formatRaw(buyRaw, buy.decimals) : null,
      buyToken: buy?.symbol ?? null,
      buyTokenListed: buy ? !buy.symbol.startsWith("unlisted") : false,
      expires: new Date(validTo * 1000).toISOString(),
      placedHere: local !== undefined,
      ...(tracking.boughtRaw && buy ? { received: formatRaw(BigInt(tracking.boughtRaw), buy.decimals), receivedConfirmedOnChain: tracking.boughtVerified === true } : {}),
      ...(tracking.note ? { note: tracking.note } : {}),
    };
  }

  /** A token address in the user's words: the trusted label, or "unlisted token" (a contract's own symbol is untrusted). */
  #describeAsset(address: Address): LimitAsset {
    if (sameAddress(address, this.#cow.weth)) return { address, symbol: this.#cow.wethLabel, decimals: 18, fromEth: false };
    const listed = this.#tokens.list().find((t) => sameAddress(t.address, address));
    return listed ? { address, symbol: listed.symbol, decimals: listed.decimals, fromEth: false } : { address, symbol: `unlisted token ${address.slice(0, 8)}…`, decimals: 18, fromEth: false };
  }

  /* ---- Internals ---- */

  #resolveAsset(text: string, side: "sell" | "buy"): { asset: LimitAsset } | { error: ErrorInfo } {
    const value = text.trim();
    const upper = value.toUpperCase();
    const native = upper === "ETH" || upper === this.#network.currencySymbol.toUpperCase();
    if (native || upper === this.#cow.wethLabel.toUpperCase() || sameAddress(value, this.#cow.weth)) {
      return { asset: { address: this.#cow.weth as Address, symbol: this.#cow.wethLabel, decimals: 18, fromEth: native && side === "sell" } };
    }
    const resolved = this.#tokens.resolve(value);
    const labels = ["ETH", this.#cow.wethLabel, ...this.#tokens.list().map((t) => t.symbol)].filter((v, i, all) => all.indexOf(v) === i).join(", ");
    if (resolved.status === "listed") return { asset: { address: resolved.token.address, symbol: resolved.token.symbol, decimals: resolved.token.decimals, fromEth: false } };
    if (resolved.status === "invalid_address") return { error: { code: "INVALID_ARGUMENTS", message: `The ${side} token is not a valid address. Use a token label from the app's list: ${labels}.` } };
    return {
      error: {
        code: "INVALID_ARGUMENTS",
        message: `Limit orders can only use ETH and tokens on the app's trusted list (${labels}). An unknown token may be a worthless imitation; ask the user to pick one from the list.`
      },
    };
  }

  #capFor(asset: LimitAsset): bigint {
    if (sameAddress(asset.address, this.#cow.weth)) {
      const listed = this.#tokens.list().find((t) => sameAddress(t.address, asset.address));
      const native = this.#policy.maxNativeTransferWei;
      return listed ? (listed.maxTransferRaw < native ? listed.maxTransferRaw : native) : native;
    }
    return (this.#tokens.list().find((t) => sameAddress(t.address, asset.address)) as ListedToken | undefined)?.maxTransferRaw ?? 0n;
  }

  /** Sell amounts of this app's open orders for `token` (they all draw on the same approval). */
  #reservedFor(token: Address, owner: Address, exceptId?: string): bigint {
    let sum = 0n;
    for (const r of this.#records.values()) {
      if (r.kind !== "limit_order" || r.id === exceptId || !sameAddress(r.from, owner) || !sameAddress(r.sell.address, token)) continue;
      if (r.order && (r.order.status === "open" || r.order.status === "settling")) sum += BigInt(r.sellAmountRaw);
    }
    return sum;
  }

  async #erc20(token: Address, data: Hex): Promise<bigint | null> {
    try {
      return decodeUint256(await this.#wallet.call({ to: token, data }), "uint256");
    } catch {
      return null;
    }
  }

  async #walletContext(): Promise<{ account: Address; chainId: number } | { error: ErrorInfo }> {
    const account = await this.#wallet.getAccount().catch(() => null);
    if (!account) return { error: { code: "WALLET_NOT_CONNECTED", message: "Your wallet is not connected, so the limit order cannot be checked. Connect your wallet, then try again." } };
    const chainId = await this.#wallet.getChainId().catch(() => null);
    if (chainId !== this.#network.chainId) {
      return { error: { code: "WRONG_NETWORK", message: `Your wallet is on chain ${chainId ?? "unknown"}, but this app places limit orders on ${this.#network.name}. Switch networks in your wallet, then try again.` } };
    }
    return { account, chainId };
  }

  async #marketCheck(
    sell: LimitAsset,
    buy: LimitAsset,
    sellAmount: bigint,
    buyAmount: bigint,
    quoted: MarketQuote | null = null,
  ): Promise<{ checks: CheckResult[]; warnings: string[]; marketBuy: bigint | null; belowBps: number | null; needsTick: boolean }> {
    const uniswap = this.#uniswap;
    const warnings: string[] = [];
    if (!uniswap) {
      return {
        checks: [c("limit_market", "fail", `ETHPS has no trusted Uniswap on ${this.#network.name} to check the market price, so limit orders cannot be placed here until it does.`)],
        warnings,
        marketBuy: null,
        belowBps: null,
        needsTick: false,
      };
    }
    // The same quote a percent-from-market limit was worked out from, so the card's percent matches it.
    const best = quoted ?? (await bestQuoteOut(this.#wallet, uniswap, { tokenIn: sell.address, tokenOut: buy.address }, sellAmount));
    if (!best) {
      return {
        checks: [c("limit_market", "fail", `Uniswap has no pool that can price ${sell.symbol} to ${buy.symbol} for this amount, so ETHPS cannot check your limit price. Try another pair of tokens or a smaller amount.`)],
        warnings,
        marketBuy: null,
        belowBps: null,
        needsTick: false,
      };
    }
    const fair = swapFairPriceCheck(await poolPriceState(this.#wallet, uniswap, { tokenIn: sell.address, tokenOut: buy.address }, best.fee, priceWindowSeconds(this.#policy)), this.#policy);
    const checks: CheckResult[] = [{ ...fair, id: "limit_fair_price" }];
    const below = belowMarketBps(buyAmount, best.amount);
    const marketText = `about ${approxRaw(best.amount, buy.decimals)} ${buy.symbol}`;
    let needsTick = false;
    if (buyAmount <= best.amount) {
      const percent = (below / 100).toFixed(2);
      if (below > MAX_BELOW_MARKET_BPS) {
        checks.push(
          c("limit_price", "fail", `Your limit is ${percent}% below the current market (${marketText} for this amount), which looks like a mistake. Check the price and its direction (per ${sell.symbol} or per ${buy.symbol}), then ask again.`),
        );
      } else {
        needsTick = true;
        checks.push(c("limit_price", "warn", `Your limit is ${percent}% below the current market (${marketText} for this amount), so the order would fill at once at your lower price.`));
        warnings.push(`This order sells below the market price (${percent}% under). It would fill at once; a swap may get you more.`);
      }
    } else {
      const above = Number(((buyAmount - best.amount) * 10_000n) / best.amount);
      checks.push(c("limit_price", "pass", `Your limit is ${(above / 100).toFixed(2)}% above the current market (${marketText} for this amount); the order fills only if the market gets there.`));
      if (above > FAR_ABOVE_MARKET_BPS) warnings.push(`Your limit is ${(above / 100).toFixed(0)}% above the market today; the order may never fill before it expires.`);
    }
    checks.push(c("limit_market", "pass", `Uniswap prices this amount at ${marketText} right now.`));
    return { checks, warnings, marketBuy: best.amount, belowBps: below, needsTick };
  }

  /** Uniswap's best quote for selling `sellAmount` across the trusted fee tiers; null when no pool can price it. */
  async #followBatch(callsId: string): Promise<Hex> {
    const deadline = this.#now() + this.#receiptTimeout;
    let reached = false;
    for (;;) {
      const status = await this.#wallet.getCallsStatus!(callsId).then(
        (x) => ((reached = true), x),
        () => null,
      );
      if (status && status.status === "not_sent") {
        throw new AccessLayerError("RPC_ERROR", "Your wallet did not send the wrap and approval, so nothing was changed and no network fee was paid. Ask the assistant to propose the order again.");
      }
      if (status && status.status !== "pending" && status.status !== "unknown") {
        const hash = status.transactionHashes[0];
        if (hash) return hash;
      }
      if (this.#now() >= deadline) {
        if (!reached) throw new AccessLayerError("BATCH_STATUS_UNKNOWN", "ETHPS could not reach your wallet to ask whether the wrap and approval went through, so the order was not signed. Check that your wallet is connected and unlocked, and look at its activity list before trying again.");
        throw new AccessLayerError("BATCH_STATUS_UNKNOWN", "Your wallet has not said whether the wrap and approval went through, so the order was not signed. Check your wallet's activity list before trying again.");
      }
      await this.#sleep(this.#poll);
    }
  }

  async #waitReceipt(hash: Hex): Promise<TransactionReceiptInfo> {
    const deadline = this.#now() + this.#receiptTimeout;
    for (;;) {
      // An error is not "not mined yet": when the last look could not reach the network, say so rather than
      // report a transaction that is still waiting and advise clearing the wallet's activity (#351).
      let receipt: TransactionReceiptInfo | null = null;
      let failed = false;
      try {
        receipt = await this.#wallet.getTransactionReceipt(hash);
      } catch {
        failed = true;
      }
      if (receipt) return receipt;
      if (this.#now() >= deadline) {
        if (failed) {
          throw new AccessLayerError(
            "RPC_ERROR",
            `The transaction was sent, but the network could not be reached to check whether it was confirmed, so the remaining steps were stopped. Check your internet connection${this.#network.isLocal ? " and that the local test chain is running" : ""}, then check your wallet's activity list before asking the assistant to propose the order again.`,
          );
        }
        // On a restarted local chain MetaMask still counts its old transactions, so it sends with a nonce
        // the chain has not reached and the transaction waits forever.
        const local = this.#network.isLocal
          ? " If you restarted the local chain, your wallet still counts its old transactions: reset this account's activity in your wallet (in MetaMask: Settings, Advanced, Clear activity tab data)."
          : "";
        // A network that does not know the hash at all: the wallet replaced it (sped up or cancelled) or it was dropped.
        if ((await this.#wallet.getTransaction(hash).catch(() => undefined)) === null) {
          throw new AccessLayerError(
            "RPC_ERROR",
            `The transaction was sent, but the network no longer knows it: it may have been sped up or cancelled in your wallet, or dropped, so the remaining steps were stopped.${local} Check your wallet's activity list, then ask the assistant to propose the order again.`,
          );
        }
        throw new AccessLayerError(
          "RPC_ERROR",
          `The transaction was sent but is not confirmed yet, so the remaining steps were stopped.${local} Check your wallet's activity list, then ask the assistant to propose the order again.`,
        );
      }
      await this.#sleep(this.#poll);
    }
  }

  #step(r: LimitRecord, kind: StepKind): LimitStep {
    const s = r.steps.find((x) => x.kind === kind);
    if (!s) throw new AccessLayerError("INTERNAL", INTERNAL_MESSAGE);
    return s;
  }

  #orderRecordByUid(uid: string): LimitOrderRecord | undefined {
    return [...this.#records.values()].find((x): x is LimitOrderRecord => x.kind === "limit_order" && sameAddress(x.uid, uid) && x.order !== undefined);
  }

  #failRecord(r: LimitRecord, err: unknown): void {
    const info = toErrorInfo(err);
    for (const s of r.steps) if (s.status === "current") s.status = "failed";
    r.state = info.code === "USER_REJECTED" ? "rejected_by_user" : "failed";
    const leftover =
      r.kind === "limit_order" && r.leftovers && (r.leftovers.wrappedRaw !== "0" || r.leftovers.approvedRaw !== "0")
        ? " The steps already done stay done; you can undo them from this card."
        : "";
    const base =
      info.code === "USER_REJECTED"
        ? r.kind === "limit_order"
          ? `You rejected a step in your wallet, so the order was not placed.${leftover}`
          : "You rejected the request in your wallet, so nothing was done."
        : `${info.message}${leftover}`;
    r.error = { code: info.code, message: base, ...(info.details?.length ? { details: info.details } : {}) };
  }

  /** Cards still waiting past their time expire now (the page also calls this on a timer). */
  expireDue(): void {
    const now = this.#now();
    for (const r of this.#records.values()) {
      if (r.state === "awaiting_user_approval" && now > r.expiresAt) {
        r.state = "expired";
        this.#publish(r);
      }
    }
  }

  #limitDigest(r: LimitOrderRecord): string {
    return digestOf({
      kind: "cow-limit-order",
      chainId: r.chainId,
      from: r.from.toLowerCase(),
      calls: r.calls.map((x) => ({ step: x.step, to: x.to.toLowerCase(), value: x.value.toString(), data: x.data.toLowerCase() })),
      domain: r.typedData.domain,
      order: r.typedData.message,
      uid: r.uid,
    });
  }

  #digestOf(r: LimitRecord): string {
    if (r.kind === "limit_order") return this.#limitDigest(r);
    if (r.kind === "cancel_order") {
      return digestOf({
        kind: "cow-cancel",
        chainId: r.chainId,
        from: r.from.toLowerCase(),
        mode: r.mode,
        uid: r.uid,
        typedData: r.typedData ?? null,
        call: r.call ? { to: r.call.to.toLowerCase(), value: r.call.value.toString(), data: r.call.data.toLowerCase() } : null,
      });
    }
    return digestOf({ kind: `cow-${r.kind}`, chainId: r.chainId, from: r.from.toLowerCase(), call: { to: r.call.to.toLowerCase(), value: r.call.value.toString(), data: r.call.data.toLowerCase() } });
  }

  #publish(r: LimitRecord): void {
    this.#settleBudget(r);
    try {
      this.#store.save([...this.#records.values()].map(toStored));
    } catch {
      // Browser storage may be unavailable; the cards still work for this page.
    }
    for (const l of this.#listeners) {
      try {
        l(r);
      } catch {
        // A listener's failure never stops the controller.
      }
    }
  }

  /**
   * Keeps the budgets in step with a limit order: not placed after all, it stops counting (only the
   * fee of a wrap or approve already sent still counts); cancelled or expired unfilled, only its fee
   * counts. Placed and open, filled, or of unknown outcome, it keeps counting.
   */
  #settleBudget(r: LimitRecord): void {
    if (!this.#budget || r.kind !== "limit_order") return;
    const id = budgetId(r.id);
    if (r.order) {
      if (r.order.status === "cancelled" || r.order.status === "expired") this.#budget.keepFeeOnly(id);
      return;
    }
    if (r.state === "running" || r.state === "done") return;
    if (r.error?.code === "INTERRUPTED") return;
    const sentSomething = r.steps.some((s) => (s.kind === "wrap" || s.kind === "approve") && s.status === "done");
    if (sentSomething) this.#budget.keepFeeOnly(id);
    else this.#budget.release(id);
  }

  /** For tests and the page: whether a record can still change. */
  static isFinal(r: LimitRecord): boolean {
    return TERMINAL.includes(r.state) && !(r.kind === "limit_order" && r.order && (r.order.status === "open" || r.order.status === "settling"));
  }
}

/** Limit orders share the spending record with proposals, under their own ids. */
const budgetId = (id: string): string => `limit:${id}`;

/** What a limit order takes from the budgets: ETH when the user sells ETH (wrapped first), else the token. */
function limitSpends(sell: LimitAsset, sellAmount: bigint, feeWei: bigint | null): Spend[] {
  const out: Spend[] = [{ asset: sell.fromEth ? "ETH" : budgetAsset(sell.address), amount: sellAmount }];
  if (feeWei !== null && feeWei > 0n) out.push({ asset: "ETH", amount: feeWei, fee: true });
  return out;
}

export { formatRaw as formatTokenAmount, orderMessage };
export type { CowOrder };
