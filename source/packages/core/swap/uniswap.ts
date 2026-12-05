import { Interface } from 'ethers';
import type { Address, Hex } from '../wallet/types.js';
import { AccessLayerError } from '../../shared/errors/errors.js';

/**
 * Uniswap v3 call encoding (QuoterV2 and SwapRouter02). Nothing here signs or sends: it only
 * builds call data and decodes quoter output, which is untrusted contract output and is validated.
 */
const quoterAbi = new Interface([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
  'function quoteExactOutputSingle((address tokenIn, address tokenOut, uint256 amount, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountIn, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);
const routerAbi = new Interface([
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)',
  'function multicall(uint256 deadline, bytes[] data) payable returns (bytes[] results)',
  'function unwrapWETH9(uint256 amountMinimum, address recipient) payable',
  'function exactOutputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountOut, uint256 amountInMaximum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountIn)',
  'function refundETH() payable',
]);

/** Slippage is in basis points: 50 = 0.5%. Below 100% by definition. */
export const MAX_SLIPPAGE_BPS = 9_999;

/**
 * Smallest output the user accepts: the quote minus the slippage tolerance, rounded down.
 * Integer math only. Throws on a negative quote or a slippage outside 0..MAX_SLIPPAGE_BPS.
 */
export function minAmountOut(quotedRaw: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > MAX_SLIPPAGE_BPS) {
    // error-message-ok: internal assertion; the checks refuse a bad slippage setting first
    throw new AccessLayerError('INVALID_ARGUMENTS', 'Slippage must be a whole number of basis points from 0 to 9999.');
  }
  // error-message-ok: internal assertion
  if (quotedRaw < 0n) throw new AccessLayerError('INVALID_ARGUMENTS', 'Quoted amount cannot be negative.');
  return (quotedRaw * BigInt(10_000 - slippageBps)) / 10_000n;
}

/**
 * Largest input the user accepts for an exact output: the quote plus the slippage tolerance,
 * rounded up. Integer math only. Throws on a negative quote or a slippage outside 0..MAX_SLIPPAGE_BPS.
 */
export function maxAmountIn(quotedRaw: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > MAX_SLIPPAGE_BPS) {
    // error-message-ok: internal assertion; the checks refuse a bad slippage setting first
    throw new AccessLayerError('INVALID_ARGUMENTS', 'Slippage must be a whole number of basis points from 0 to 9999.');
  }
  // error-message-ok: internal assertion
  if (quotedRaw < 0n) throw new AccessLayerError('INVALID_ARGUMENTS', 'Quoted amount cannot be negative.');
  return (quotedRaw * BigInt(10_000 + slippageBps) + 9_999n) / 10_000n;
}

export interface ExactInputSingle {
  readonly tokenIn: Address;
  readonly tokenOut: Address;
  readonly fee: number;
  readonly amountIn: bigint;
}

/** QuoterV2 `quoteExactInputSingle`. Meant for a read-only `eth_call`; the quoter is non-view by design. */
export function encodeQuoteExactInputSingle(p: ExactInputSingle): Hex {
  return quoterAbi.encodeFunctionData('quoteExactInputSingle', [
    { tokenIn: p.tokenIn, tokenOut: p.tokenOut, amountIn: p.amountIn, fee: p.fee, sqrtPriceLimitX96: 0n },
  ]) as Hex;
}

/** First return value of `quoteExactInputSingle` (amountOut). Rejects anything malformed. */
export function decodeQuoteAmountOut(data: Hex): bigint {
  // Four 32-byte words: amountOut, sqrtPriceX96After, initializedTicksCrossed, gasEstimate.
  if (!/^0x[0-9a-fA-F]*$/.test(data) || data.length !== 2 + 4 * 64) {
    throw new AccessLayerError('RPC_ERROR', 'Uniswap returned a price that could not be read. Try again; if it keeps happening, the network may be returning bad data.');
  }
  const [amountOut] = quoterAbi.decodeFunctionResult('quoteExactInputSingle', data) as unknown as [bigint];
  return amountOut;
}

export interface SwapCall extends ExactInputSingle {
  /** Who receives the output. The controller always passes the sender's own address. */
  readonly recipient: Address;
  readonly amountOutMinimum: bigint;
  /** Unix seconds; the router reverts after it. */
  readonly deadline: bigint;
  /**
   * Token -> ETH only: after the swap, the router unwraps its WETH and pays at least
   * `amountOutMinimum` in ETH to this address. `recipient` must then be the router itself.
   */
  readonly unwrapWethTo?: Address;
}

/**
 * SwapRouter02 `multicall(deadline, [exactInputSingle(...)])`, plus `unwrapWETH9(min, to)` when
 * `unwrapWethTo` is set. `exactInputSingle` itself has no deadline in SwapRouter02; the multicall
 * wrapper enforces it. No price limit is set: the minimum output is the protection, and with
 * unwrapping it is enforced by both calls.
 */
export function encodeSwapExactInputSingle(p: SwapCall): Hex {
  const swap = routerAbi.encodeFunctionData('exactInputSingle', [
    {
      tokenIn: p.tokenIn,
      tokenOut: p.tokenOut,
      fee: p.fee,
      recipient: p.recipient,
      amountIn: p.amountIn,
      amountOutMinimum: p.amountOutMinimum,
      sqrtPriceLimitX96: 0n,
    },
  ]);
  const calls = p.unwrapWethTo === undefined ? [swap] : [swap, routerAbi.encodeFunctionData('unwrapWETH9', [p.amountOutMinimum, p.unwrapWethTo])];
  return routerAbi.encodeFunctionData('multicall', [p.deadline, calls]) as Hex;
}

/* ---------------------------------------------------------------- pool price (fair-price check) */

const poolAbi = new Interface([
  'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
]);

const malformed = (what: string) => new AccessLayerError('RPC_ERROR', `The Uniswap ${what} returned data that could not be read. Try again; if it keeps happening, the network may be returning bad data.`);

/** UniswapV3Factory `getPool`. Token order does not matter. */
export const encodeGetPool = (tokenA: Address, tokenB: Address, fee: number): Hex => poolAbi.encodeFunctionData('getPool', [tokenA, tokenB, fee]) as Hex;

/** A single address return value (getPool). */
export function decodeAddress(data: Hex): Address {
  if (!/^0x[0-9a-fA-F]{64}$/.test(data)) throw malformed('factory');
  const [address] = poolAbi.decodeFunctionResult('getPool', data) as unknown as [string];
  return address as Address;
}

export const encodeSlot0 = (): Hex => poolAbi.encodeFunctionData('slot0', []) as Hex;

/** The pool's current tick (price = 1.0001^tick) from `slot0()`. */
export function decodeSlot0Tick(data: Hex): number {
  if (!/^0x[0-9a-fA-F]*$/.test(data) || data.length !== 2 + 7 * 64) throw malformed('pool');
  const result = poolAbi.decodeFunctionResult('slot0', data);
  return Number(result[1] as bigint);
}

/** `observe([window, 0])`: tick cumulatives `window` seconds ago and now. */
export const encodeObserve = (windowSeconds: number): Hex => poolAbi.encodeFunctionData('observe', [[windowSeconds, 0]]) as Hex;

/**
 * Time-weighted mean tick over the window, from `observe([window, 0])`. Rounds toward negative
 * infinity, as Uniswap's OracleLibrary.consult does.
 */
export function decodeMeanTick(data: Hex, windowSeconds: number): number {
  let cumulatives: readonly bigint[];
  try {
    cumulatives = (poolAbi.decodeFunctionResult('observe', data)[0] as { toArray(): bigint[] }).toArray();
  } catch {
    throw malformed('pool oracle');
  }
  if (cumulatives.length !== 2 || !Number.isInteger(windowSeconds) || windowSeconds <= 0) throw malformed('pool oracle');
  const delta = cumulatives[1]! - cumulatives[0]!;
  const window = BigInt(windowSeconds);
  let mean = delta / window; // BigInt division truncates toward zero
  if (delta < 0n && delta % window !== 0n) mean -= 1n;
  return Number(mean);
}

/** Largest tick distance whose price ratio stays within `bps` (one tick is a 0.01% step). */
export function maxTickDeviation(bps: number): number {
  return Math.floor(Math.log(1 + bps / 10_000) / Math.log(1.0001));
}

/* ---------------------------------------------------------------- exact output */

export interface ExactOutputSingle {
  readonly tokenIn: Address;
  readonly tokenOut: Address;
  readonly fee: number;
  readonly amountOut: bigint;
}

/** QuoterV2 `quoteExactOutputSingle`: the input needed for exactly `amountOut`. For `eth_call` only. */
export function encodeQuoteExactOutputSingle(p: ExactOutputSingle): Hex {
  return quoterAbi.encodeFunctionData('quoteExactOutputSingle', [
    { tokenIn: p.tokenIn, tokenOut: p.tokenOut, amount: p.amountOut, fee: p.fee, sqrtPriceLimitX96: 0n },
  ]) as Hex;
}

/** First return value of `quoteExactOutputSingle` (amountIn). Same four-word shape as the exact-input quote. */
export const decodeQuoteAmountIn = (data: Hex): bigint => decodeQuoteAmountOut(data);

export interface ExactOutputSwapCall extends ExactOutputSingle {
  /** Who receives the output: the sender, or the router itself when it then unwraps to ETH. */
  readonly recipient: Address;
  readonly amountInMaximum: bigint;
  /** Unix seconds; the router reverts after it. */
  readonly deadline: bigint;
  /** ETH in: return the ETH the swap did not use to the caller in the same transaction. */
  readonly refundEth?: boolean;
  /** ETH out: unwrap exactly `amountOut` of WETH and pay it to this address. */
  readonly unwrapWethTo?: Address;
}

/**
 * SwapRouter02 `multicall(deadline, [exactOutputSingle(...), refundETH() | unwrapWETH9(amountOut, to)])`.
 * The router takes at most `amountInMaximum`; the user receives exactly `amountOut`.
 */
export function encodeSwapExactOutputSingle(p: ExactOutputSwapCall): Hex {
  const swap = routerAbi.encodeFunctionData('exactOutputSingle', [
    {
      tokenIn: p.tokenIn,
      tokenOut: p.tokenOut,
      fee: p.fee,
      recipient: p.recipient,
      amountOut: p.amountOut,
      amountInMaximum: p.amountInMaximum,
      sqrtPriceLimitX96: 0n,
    },
  ]);
  const calls = [swap];
  if (p.refundEth) calls.push(routerAbi.encodeFunctionData('refundETH', []));
  if (p.unwrapWethTo !== undefined) calls.push(routerAbi.encodeFunctionData('unwrapWETH9', [p.amountOut, p.unwrapWethTo]));
  return routerAbi.encodeFunctionData('multicall', [p.deadline, calls]) as Hex;
}
