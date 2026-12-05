import type { UniswapConfig } from "../../shared/config/uniswap.js";
import type { PoolPriceState } from "../validation/swap-checks.js";
import type { Address, Hex, TransactionWallet } from "../wallet/types.js";
import {
  decodeAddress,
  decodeMeanTick,
  decodeQuoteAmountOut,
  decodeSlot0Tick,
  encodeGetPool,
  encodeObserve,
  encodeQuoteExactInputSingle,
  encodeSlot0,
} from "./uniswap.js";

/** Reads of a Uniswap pool through the user's RPC, shared by swaps (ChainReads) and limit orders. */
type Caller = Pick<TransactionWallet, "call">;
type Pair = { readonly tokenIn: Address; readonly tokenOut: Address };

/** Quoter output for one pool; null when that pool cannot quote (absent, empty, RPC error). */
export async function quoteOut(wallet: Caller, uniswap: UniswapConfig, pool: Pair, amountIn: bigint, fee: number): Promise<bigint | null> {
  try {
    const data = await wallet.call({
      to: uniswap.quoter as Address,
      data: encodeQuoteExactInputSingle({ tokenIn: pool.tokenIn, tokenOut: pool.tokenOut, fee, amountIn }),
    });
    return decodeQuoteAmountOut(data);
  } catch {
    return null;
  }
}

/**
 * Quotes every configured fee tier and keeps the largest output. The quoter simulates the real
 * trade against the pool, so a larger quote is a genuinely better trade.
 */
export async function bestQuoteOut(wallet: Caller, uniswap: UniswapConfig, pool: Pair, amountIn: bigint): Promise<{ fee: number; amount: bigint } | null> {
  const quotes = await Promise.all(uniswap.feeTiers.map(async (fee) => ({ fee, amount: await quoteOut(wallet, uniswap, pool, amountIn, fee) })));
  let best: { fee: number; amount: bigint } | null = null;
  for (const q of quotes) {
    if (q.amount !== null && q.amount > 0n && (best === null || q.amount > best.amount)) best = { fee: q.fee, amount: q.amount };
  }
  return best;
}

/**
 * The pool's current tick and its time-weighted mean tick over `window` seconds (the policy's,
 * priceWindowSeconds; null: no window). A failing `observe` means the pool keeps too little history for it.
 */
export async function poolPriceState(wallet: Caller, uniswap: UniswapConfig, pool: Pair, fee: number, window: number | null): Promise<PoolPriceState> {
  if (window === null) return { kind: "unavailable" };
  let address: Address;
  let currentTick: number;
  try {
    address = decodeAddress(await wallet.call({ to: uniswap.factory as Address, data: encodeGetPool(pool.tokenIn, pool.tokenOut, fee) }));
    if (/^0x0{40}$/i.test(address)) return { kind: "unavailable" };
    currentTick = decodeSlot0Tick(await wallet.call({ to: address, data: encodeSlot0() }));
  } catch {
    return { kind: "unavailable" };
  }
  let observed: Hex;
  try {
    observed = await wallet.call({ to: address, data: encodeObserve(window) });
  } catch {
    return { kind: "no_history" };
  }
  try {
    return { kind: "ticks", currentTick, meanTick: decodeMeanTick(observed, window) };
  } catch {
    return { kind: "unavailable" };
  }
}
