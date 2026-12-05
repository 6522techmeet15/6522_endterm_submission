import type { Budget } from "./budgets.js";

export interface SpendingPolicy {
  readonly allowedChainIds: readonly number[];
  readonly maxNativeTransferWei: bigint;
  readonly allowedRecipients?: readonly string[];
  readonly requireApproval: boolean;
  /**
   * Uniswap swaps: how much less than the quote the user accepts, in basis points (50 = 0.5%).
   * Set by the user/app only, never by the model. Missing means swaps are refused.
   */
  readonly swapSlippageBps?: number;
  /**
   * Uniswap swaps: how far the pool's current price may be from its own time-weighted average
   * before a swap is refused as possibly manipulated, in basis points (200 = 2%). Missing means
   * swaps are refused.
   */
  readonly swapMaxPriceDeviationBps?: number;
  /** Averaging window for that check, in seconds. Default 1800 (30 minutes). */
  readonly swapPriceWindowSeconds?: number;
  /**
   * Dollar amounts paid in ETH: the oldest ETH/USD price accepted, in seconds. Default 3600 (one hour,
   * Chainlink's ETH/USD heartbeat).
   */
  readonly usdPriceMaxAgeSeconds?: number;
  /**
   * Dollar amounts paid in ETH: how far the price may move between the proposal and sending, in basis
   * points (100 = 1%). Further than this and nothing is sent; the user asks again. Default 100.
   */
  readonly usdMaxPriceMoveBps?: number;
  /**
   * Spending budgets (#108): at most this much of an asset per rolling day or week, over every way
   * the app sends. Set by the user in Settings only. Missing or empty: no budget.
   */
  readonly budgets?: readonly Budget[];
  /**
   * Groups: what all payments in one group may send together, as a whole-number multiple of the limit
   * for one payment (ETH and each listed token). Default 3. Set by the user/app only, never by the model.
   */
  readonly batchLimitMultiplier?: number;
}

export type PolicyDecision =
  | { readonly status: "allowed"; readonly reasons: readonly string[] }
  | { readonly status: "denied"; readonly reasons: readonly string[] }
  | { readonly status: "needs_clarification"; readonly reasons: readonly string[] };
