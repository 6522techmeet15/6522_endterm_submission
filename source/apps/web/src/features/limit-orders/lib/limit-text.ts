import { formatTokenAmount, ratioText, type LimitOrderRecord, type LimitRecord, type LimitState, type LimitTick, type OrderStatus } from "#packages/core/limit/index.js";
import { NETWORK } from "@/lib/config";
import type { Tone } from "@/lib/utils";

/** Every text on a limit-order card is written here from the controller's record, never by the model. */

export const STATE_TEXT: Record<LimitState, [string, Tone]> = {
  awaiting_user_approval: ["Waiting for you", "caution"],
  running: ["In progress", "accent"],
  done: ["Done", "positive"],
  rejected_by_user: ["Rejected in your wallet", "neutral"],
  failed: ["Stopped", "negative"],
  cancelled: ["Dismissed", "neutral"],
  expired: ["Expired", "neutral"],
};

export const ORDER_TEXT: Record<OrderStatus, [string, Tone]> = {
  open: ["Open", "accent"],
  settling: ["Being filled", "accent"],
  filled: ["Filled", "positive"],
  cancelled: ["Cancelled", "neutral"],
  expired: ["Expired", "neutral"],
};

/** The badge: an order's own status once it is placed, else the card's state. */
export function badgeOf(r: LimitRecord): [string, Tone] {
  return r.kind === "limit_order" && r.order ? ORDER_TEXT[r.order.status] : STATE_TEXT[r.state];
}

export const amount = (raw: string, decimals: number) => formatTokenAmount(BigInt(raw), decimals);

/** Estimates (market quote, network fee): at most 6 decimals. Signed amounts always use `amount`, exact. */
export function approx(raw: string, decimals: number): string {
  const [whole, fraction = ""] = formatTokenAmount(BigInt(raw), decimals).split(".");
  const kept = fraction.slice(0, 6).replace(/0+$/, "");
  if (kept === "" && whole === "0" && BigInt(raw) > 0n) return "less than 0.000001";
  return kept ? `${whole}.${kept}` : (whole as string);
}

/** The network's own currency when the user sold it (it is wrapped to WETH first). */
export const sellUnit = (r: LimitOrderRecord) => (r.sell.fromEth ? NETWORK.currencySymbol : r.sell.symbol);

/** The approval window's title for a waiting card. */
export function limitTitle(r: LimitRecord): string {
  if (r.kind === "limit_order") return "Place this limit order?";
  return r.kind === "cancel_order" ? "Cancel this limit order?" : "Undo this step?";
}

export function kindText(r: LimitRecord): string {
  if (r.kind === "limit_order") return "Limit order";
  if (r.kind === "cancel_order") return r.mode === "free" ? "Cancel limit order (free)" : "Cancel limit order on-chain";
  return r.kind === "unwrap" ? "Undo: unwrap WETH" : "Undo: remove CoW's approval";
}

/** One line: "sell 0.1 ETH for at least 310 TDAI". */
export function summaryOf(r: LimitRecord): string {
  if (r.kind === "limit_order") return `sell ${amount(r.sellAmountRaw, r.sell.decimals)} ${sellUnit(r)} for at least ${amount(r.buyAmountRaw, r.buy.decimals)} ${r.buy.symbol}`;
  if (r.kind === "cancel_order") return `${r.mode === "free" ? "free cancellation" : "on-chain cancellation"} of: ${r.orderSummary.charAt(0).toLowerCase()}${r.orderSummary.slice(1)}`;
  return r.steps[0]?.label.toLowerCase() ?? kindText(r).toLowerCase();
}

export function pricesOf(r: LimitOrderRecord): { perSell: string; perBuy: string } {
  const sell = BigInt(r.sellAmountRaw);
  const buy = BigInt(r.buyAmountRaw);
  return {
    perSell: `${ratioText(buy, r.buy.decimals, sell, r.sell.decimals)} ${r.buy.symbol} per ${r.sell.symbol}`,
    perBuy: `${ratioText(sell, r.sell.decimals, buy, r.buy.decimals)} ${r.sell.symbol} per ${r.buy.symbol}`,
  };
}

/** What MetaMask will ask, for the waiting card. */
export function promptsText(r: LimitOrderRecord): string {
  const txs = r.calls.length;
  if (txs === 0) return "once, to sign the order";
  if (txs === 2) return "up to three times: for the wrap and the approval (one window when your wallet can send them together), then to sign the order";
  return "twice: once for the transaction, then once to sign the order";
}

/**
 * The ticks a card needs before Approve. `outsideWords`: the app never saw the user's words (an
 * outside assistant chats with them), so values come from that assistant, not from pasted text.
 */
export function requiredTicks(r: LimitRecord, outsideWords = false): { tick: LimitTick; text: string }[] {
  if (r.kind !== "limit_order") return [];
  const from = outsideWords ? "the assistant, not from words this page saw you type" : "text I pasted";
  const out: { tick: LimitTick; text: string }[] = [];
  const pasted = r.pastedValues ?? [];
  if (pasted.includes("amount")) out.push({ tick: "pasted_amount", text: `The amount (${amount(r.sellAmountRaw, r.sell.decimals)} ${sellUnit(r)}) came from ${from}. I checked it.` });
  if (pasted.includes("price")) {
    const price = r.fromMarket ? `${r.fromMarket.percent}% ${r.fromMarket.direction} the market` : r.limitPrice;
    out.push({ tick: "pasted_price", text: `The limit price (${price}) came from ${from}. I checked it.` });
  }
  if (r.needsBelowMarketTick) out.push({ tick: "below_market", text: "I know this sells below the current market price and would fill at once." });
  return out;
}

/** Placed and still able to fill. */
export const isLive = (r: LimitRecord): r is LimitOrderRecord & { order: NonNullable<LimitOrderRecord["order"]> } =>
  r.kind === "limit_order" && r.order !== undefined && (r.order.status === "open" || r.order.status === "settling");

/** A key that changes once per outcome worth a chat line. */
export const outcomeKey = (r: LimitRecord) => `${r.state}:${r.kind === "limit_order" ? (r.order?.status ?? "") : ""}`;

/** Why it stopped: the error, then each failed check's own message (they say how to fix it). */
const why = (r: LimitRecord) => [r.error?.message ?? "", ...(r.error?.details ?? [])].filter(Boolean).join(" ");

/** The chat line for a card's new outcome, written by code; null when there is nothing to say. */
export function outcomeLine(r: LimitRecord): string | null {
  const what = summaryOf(r);
  if (r.kind === "limit_order") {
    if (r.state === "done" && r.order) {
      const until = new Date(r.validTo * 1000).toLocaleString();
      if (r.order.status === "open") return `Limit order placed: ${what}. CoW fills it if the market reaches your price before ${until}.`;
      if (r.order.status === "filled") {
        const got = r.order.boughtRaw ? ` You received ${amount(r.order.boughtRaw, r.buy.decimals)} ${r.buy.symbol}${r.order.boughtVerified ? ", confirmed on-chain" : ""}.` : "";
        return `Limit order filled: ${what}.${got}`;
      }
      if (r.order.status === "cancelled") return `Limit order cancelled: ${what}.`;
      if (r.order.status === "expired") return `Limit order expired without being filled: ${what}.`;
      return null;
    }
    if (r.state === "failed" || r.state === "rejected_by_user") return `Limit order not placed (${what}). ${why(r)}`.trim();
    return null;
  }
  if (r.state === "done") return r.kind === "cancel_order" && r.warnings.length ? `Done: ${what}. ${r.warnings.join(" ")}` : `Done: ${what}.`;
  if (r.state === "failed" || r.state === "rejected_by_user") return `Not done (${what}). ${why(r)}`.trim();
  return null;
}

const LIMIT_TOOLS = new Set(["propose_limit_order", "list_limit_orders", "propose_cancel_limit_order"]);

/**
 * Why a limit-order tool made nothing, in the controller's own words, for the page to show the user.
 * Null when it made something,
 * asked a question, or failed checks (that card's outcome line says which).
 */
export function limitToolRefusal(tool: string, result: { ok: boolean; result?: unknown; error?: { message?: unknown } }): string | null {
  if (!LIMIT_TOOLS.has(tool)) return null;
  const error = result.ok ? (result.result as { status?: unknown; error?: { message?: unknown } } | null)?.status === "invalid" && (result.result as { error?: { message?: unknown } }).error : result.error;
  return error && typeof error.message === "string" && error.message ? error.message : null;
}
