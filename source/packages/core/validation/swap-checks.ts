import { formatUnits } from 'ethers';
import { Erc20ApproveIntentSchema, type Erc20ApproveIntent } from '../intent/approve.js';
import { swapMaxIn, SwapIntentSchema, type SwapAsset, type SwapIntent } from '../intent/swap.js';
import type { SpendingPolicy } from '../permissions/policy.js';
import type { ListedToken } from '../permissions/token-registry.js';
import { MAX_SLIPPAGE_BPS, maxAmountIn, maxTickDeviation, minAmountOut } from '../swap/uniswap.js';
import { APPROVAL_NOT_REQUIRED, c, ethAmountText, TOKEN_BALANCE_UNREADABLE, wrongChainMessage, type CheckResult } from './checks.js';

const ASK_AGAIN_FOR_QUOTE = 'Ask the assistant to propose the swap again for a fresh quote.';
const NOT_SET_UP = 'Swaps cannot be made here until the app is set up for them.';

export interface SwapOfflineContext {
  readonly configuredChainId: number;
  /** Whether the app has a trusted Uniswap deployment for this network. */
  readonly swapConfigured: boolean;
  /** Each side looked up now: "ETH", the token's trusted-list entry, or undefined when it is not listed. */
  readonly tokenIn: SwapAsset | undefined;
  readonly tokenOut: SwapAsset | undefined;
}

/** "1.5 TDAI" with the token's trusted label and decimals; ETH has 18. */
function amountText(raw: bigint, asset: SwapAsset | undefined): string {
  if (asset === 'ETH') return `${formatUnits(raw, 18)} ETH`;
  return asset ? `${formatUnits(raw, asset.decimals)} ${asset.symbol}` : `${raw.toString()} units`;
}

const parseRaw = (text: string): bigint | null => {
  try {
    return BigInt(text);
  } catch {
    return null;
  }
};

/**
 * Checks for a Uniswap swap that need no chain state. The slippage and the minimum output are
 * recomputed from the app's policy every time, so a stored intent with a looser minimum fails.
 */
export function runSwapOfflineChecks(intent: SwapIntent, policy: SpendingPolicy, ctx: SwapOfflineContext): CheckResult[] {
  const out: CheckResult[] = [];
  out.push(
    SwapIntentSchema.safeParse(intent).success
      ? c('schema', 'pass', 'Intent matches the swap schema.')
      : c('schema', 'fail', `The assistant's swap proposal is incomplete or malformed, so it cannot be checked. ${ASK_AGAIN_FOR_QUOTE}`),
  );
  out.push(chainConfigured(intent.chainId, ctx.configuredChainId));
  out.push(
    ctx.swapConfigured
      ? c('swap_configured', 'pass', "Swaps go through the app's trusted Uniswap router for this network.")
      : c('swap_configured', 'fail', `This app has no trusted Uniswap set up for this network. ${NOT_SET_UP}`),
  );
  out.push(chainAllowed(intent.chainId, policy));

  // The caps apply to the most that can leave the wallet: the exact input, or the approved maximum.
  const amountIn = parseRaw(swapMaxIn(intent));
  const amountOut = intent.mode === 'exact_output' ? parseRaw(intent.amountOutRaw) : 1n;
  if (amountIn === null || amountIn <= 0n || amountOut === null || amountOut <= 0n) {
    out.push(c('amount_positive', 'fail', 'The swap amount is zero or not a number. Ask again with an amount above zero.'));
  } else {
    out.push(c('amount_positive', 'pass', 'Amount is greater than zero.'));
    if (intent.tokenIn === 'ETH') {
      // The same per-action ETH limit as transfers: at most this much ETH leaves the wallet.
      out.push(
        amountIn <= policy.maxNativeTransferWei
          ? c('policy_spending_limit', 'pass', `ETH paid is within the assistant's limit of ${ethAmountText(policy.maxNativeTransferWei)} ETH per transaction.`)
          : c(
              'policy_spending_limit',
              'fail',
              `This swap could pay more ETH than the assistant may spend in one transaction (${ethAmountText(policy.maxNativeTransferWei)} ETH, set in Settings). Ask again with that amount or less, or raise the limit in Settings.`,
            ),
      );
    } else {
      out.push(tokenCap(amountIn, ctx.tokenIn === 'ETH' ? undefined : ctx.tokenIn, 'paid'));
    }
  }

  out.push(sidesTrusted(intent, ctx));

  const policyBps = policy.swapSlippageBps;
  const policyBpsValid = policyBps !== undefined && Number.isInteger(policyBps) && policyBps >= 0 && policyBps <= MAX_SLIPPAGE_BPS;
  if (!policyBpsValid) {
    out.push(c('swap_slippage', 'fail', `The app has no valid slippage setting, so swaps are switched off. ${NOT_SET_UP}`));
  } else if (intent.slippageBps !== policyBps) {
    out.push(c('swap_slippage', 'fail', `The proposal uses a different price tolerance than the app's setting of ${formatBps(policyBps)}. ${ASK_AGAIN_FOR_QUOTE}`));
  } else {
    out.push(c('swap_slippage', 'pass', `Slippage tolerance is the configured ${formatBps(policyBps)}.`));
  }

  out.push(
    intent.mode === 'exact_input'
      ? minOutCheck(intent, policyBpsValid ? policyBps : undefined, ctx.tokenOut)
      : maxInCheck(intent, policyBpsValid ? policyBps : undefined, ctx.tokenIn),
  );
  out.push(approvalRequired(policy));
  return out;
}

/**
 * Both sides must be ETH or on the trusted list right now (one check, so it can be found by id).
 * There is no acknowledgement override, unlike transfers.
 */
function sidesTrusted(intent: SwapIntent, ctx: SwapOfflineContext): CheckResult {
  const listedLabel = (side: string, listed: SwapAsset | undefined) => (side === 'ETH' ? 'ETH' : listed && listed !== 'ETH' ? listed.symbol : null);
  const paid = listedLabel(intent.tokenIn, ctx.tokenIn);
  const bought = listedLabel(intent.tokenOut, ctx.tokenOut);
  if (paid === null) return c('token_trusted', 'fail', "The token you would pay is not on the app's trusted token list, so ETHPS will not swap it. Only listed tokens can be swapped.");
  if (bought === null) return c('token_trusted', 'fail', "The token you would get is not on the app's trusted token list, so ETHPS will not swap for it. Only listed tokens can be swapped.");
  return c('token_trusted', 'pass', `Both sides (${paid} paid, ${bought} bought) are ETH or on the app's trusted token list.`);
}

/** The listed token's per-action cap. Without a listed token there is no cap, so this fails. */
function tokenCap(amount: bigint, token: ListedToken | undefined, verb: 'paid' | 'approved'): CheckResult {
  if (!token) return c('policy_token_limit', 'fail', `The token ${verb} is not on the trusted list, so it has no limit and the amount cannot be allowed. Only listed tokens can be used.`);
  return amount <= token.maxTransferRaw
    ? c('policy_token_limit', 'pass', `${token.symbol} ${verb} is within its limit of ${formatUnits(token.maxTransferRaw, token.decimals)} per action.`)
    : c(
        'policy_token_limit',
        'fail',
        `${token.symbol} ${verb} is more than the app allows per action (${formatUnits(token.maxTransferRaw, token.decimals)} ${token.symbol}). Ask again with that amount or less.`,
      );
}

type ExactInput = Extract<SwapIntent, { mode: 'exact_input' }>;
type ExactOutput = Extract<SwapIntent, { mode: 'exact_output' }>;

/** Exact output: the maximum input must be exactly the quote plus the policy's slippage. */
function maxInCheck(intent: ExactOutput, policyBps: number | undefined, tokenIn: SwapAsset | undefined): CheckResult {
  const quoted = parseRaw(intent.quotedAmountInRaw);
  const max = parseRaw(intent.maxAmountInRaw);
  if (quoted === null || max === null || quoted <= 0n) return c('swap_max_in', 'fail', `The quote or the most you would pay is not a valid amount. ${ASK_AGAIN_FOR_QUOTE}`);
  if (policyBps === undefined) return c('swap_max_in', 'fail', `The most you would pay cannot be checked without the app's slippage setting. ${NOT_SET_UP}`);
  if (max !== maxAmountIn(quoted, policyBps)) {
    return c('swap_max_in', 'fail', `The most you would pay does not match the quote plus the app's price tolerance. ${ASK_AGAIN_FOR_QUOTE}`);
  }
  return c('swap_max_in', 'pass', `The swap reverts on-chain if it would cost more than ${amountText(max, tokenIn)}.`);
}

function minOutCheck(intent: ExactInput, policyBps: number | undefined, tokenOut: SwapAsset | undefined): CheckResult {
  const quoted = parseRaw(intent.quotedAmountOutRaw);
  const min = parseRaw(intent.minAmountOutRaw);
  if (quoted === null || min === null) return c('swap_min_out', 'fail', `The quote or the least you would get is not a valid amount. ${ASK_AGAIN_FOR_QUOTE}`);
  if (policyBps === undefined) return c('swap_min_out', 'fail', `The least you would get cannot be checked without the app's slippage setting. ${NOT_SET_UP}`);
  if (min !== minAmountOut(quoted, policyBps)) {
    return c('swap_min_out', 'fail', `The least you would get does not match the quote minus the app's price tolerance. ${ASK_AGAIN_FOR_QUOTE}`);
  }
  if (min === 0n) return c('swap_min_out', 'fail', 'The least you would get is zero, so the swap would accept any price. Try a larger amount.');
  return c('swap_min_out', 'pass', `The swap reverts on-chain if it would pay out less than ${amountText(min, tokenOut)}.`);
}

/**
 * Online checks for a swap that pays with a token: the user holds enough, and the router may take
 * enough. An allowance above the swap amount is left over from an earlier approval; it still lets
 * the swap through but is pointed out, because the router could take the rest later.
 */
export function swapTokenInChecks(balanceRaw: bigint | null, allowanceRaw: bigint | null, amountIn: bigint, token: ListedToken | undefined): CheckResult[] {
  const out: CheckResult[] = [];
  if (balanceRaw === null) out.push(c('token_balance', 'fail', TOKEN_BALANCE_UNREADABLE));
  else {
    out.push(
      balanceRaw >= amountIn
        ? c('token_balance', 'pass', 'Token balance covers the amount.')
        : c(
            'token_balance',
            'fail',
            `Your account has ${amountText(balanceRaw, token)}, but this swap needs ${amountText(amountIn, token)}. Swap less or add tokens, then try again.`,
          ),
    );
  }
  if (allowanceRaw === null) {
    out.push(c('swap_allowance', 'fail', 'Could not read how much Uniswap may spend from your account, so ETHPS cannot confirm the swap would go through. This is usually a brief network problem; try again.'));
  }
  else if (allowanceRaw < amountIn) {
    out.push(c('swap_allowance', 'fail', `Uniswap may only spend ${amountText(allowanceRaw, token)} from your account, but the swap needs ${amountText(amountIn, token)}. Approve Uniswap for this amount first: ask the assistant to set up the approval, then the swap.`));
  } else if (allowanceRaw > amountIn) {
    out.push(
      c(
        'swap_allowance',
        'warn',
        `The Uniswap router may spend more than this swap (${allowanceRaw >= 2n ** 255n ? 'unlimited' : amountText(allowanceRaw, token)}), from an earlier approval. The rest stays approved after the swap; you can revoke it in your wallet.`,
      ),
    );
  } else {
    out.push(c('swap_allowance', 'pass', 'The Uniswap router may spend exactly the swap amount.'));
  }
  return out;
}

export interface ApproveOfflineContext {
  readonly configuredChainId: number;
  /** The configured Uniswap router, or undefined when this network has none. */
  readonly router: string | undefined;
  /** The token looked up in the trusted list now; undefined when it is not listed. */
  readonly token: ListedToken | undefined;
}

/**
 * Checks for an approval created for a swap. The spender must be the configured router and the
 * amount must fit the token's per-action cap, which also rules out an unlimited approval.
 */
export function runApproveOfflineChecks(intent: Erc20ApproveIntent, policy: SpendingPolicy, ctx: ApproveOfflineContext): CheckResult[] {
  const out: CheckResult[] = [];
  out.push(
    Erc20ApproveIntentSchema.safeParse(intent).success
      ? c('schema', 'pass', 'Intent matches the approval schema.')
      : c('schema', 'fail', 'The assistant\'s approval proposal is incomplete or malformed, so it cannot be checked. Ask the assistant to propose it again.'),
  );
  out.push(chainConfigured(intent.chainId, ctx.configuredChainId));
  out.push(
    ctx.router !== undefined
      ? c('swap_configured', 'pass', "The app has a trusted Uniswap router for this network.")
      : c('swap_configured', 'fail', `This app has no trusted Uniswap set up for this network. ${NOT_SET_UP}`),
  );
  out.push(chainAllowed(intent.chainId, policy));
  out.push(
    ctx.router !== undefined && intent.spender.toLowerCase() === ctx.router.toLowerCase()
      ? c('approve_spender', 'pass', "The spender is the app's trusted Uniswap router.")
      : c('approve_spender', 'fail', "This would let an address other than the app's trusted Uniswap router spend your tokens, so it is refused. Ask for the swap again and let the app set up the approval."),
  );
  out.push(
    ctx.token
      ? c('token_trusted', 'pass', `Token (${ctx.token.symbol}) is on the app's trusted token list.`)
      : c('token_trusted', 'fail', "This token is not on the app's trusted token list, so ETHPS will not approve it. Only listed tokens can be swapped."),
  );
  const amount = parseRaw(intent.amountRaw);
  if (amount === null || amount <= 0n) {
    out.push(c('amount_positive', 'fail', 'The approval amount is zero or not a number. Ask again with an amount above zero.'));
  } else {
    out.push(c('amount_positive', 'pass', 'Amount is greater than zero.'));
    out.push(tokenCap(amount, ctx.token, 'approved'));
  }
  out.push(approvalRequired(policy));
  return out;
}

/**
 * Re-quote just before execution, from the same pool. Exact input: the output now quoted must still
 * reach the approved minimum. Exact output: the input now needed must stay within the approved
 * maximum. Otherwise the swap is refused here instead of being sent and reverting on-chain.
 */
export function swapPriceCheck(
  currentQuoteRaw: bigint | null,
  intent: SwapIntent,
  sides: { readonly tokenIn: SwapAsset | undefined; readonly tokenOut: SwapAsset | undefined },
): CheckResult {
  if (currentQuoteRaw === null) return c('swap_price', 'fail', 'Could not get a fresh price from Uniswap, so ETHPS cannot confirm the price still holds. This is usually a brief network problem; try again.');
  if (intent.mode === 'exact_output') {
    const max = BigInt(intent.maxAmountInRaw);
    return currentQuoteRaw <= max
      ? c('swap_price', 'pass', `Uniswap now needs ${amountText(currentQuoteRaw, sides.tokenIn)}, within the approved maximum.`)
      : c(
          'swap_price',
          'fail',
          `The price moved: Uniswap now needs ${amountText(currentQuoteRaw, sides.tokenIn)}, above the approved maximum of ${amountText(max, sides.tokenIn)}. ${ASK_AGAIN_FOR_QUOTE}`,
        );
  }
  const min = BigInt(intent.minAmountOutRaw);
  return currentQuoteRaw >= min
    ? c('swap_price', 'pass', `Uniswap still quotes ${amountText(currentQuoteRaw, sides.tokenOut)}, at or above the approved minimum.`)
    : c(
        'swap_price',
        'fail',
        `The price moved: Uniswap now quotes ${amountText(currentQuoteRaw, sides.tokenOut)}, below the approved minimum of ${amountText(min, sides.tokenOut)}. ${ASK_AGAIN_FOR_QUOTE}`,
      );
}

/** Default averaging window for the fair-price check: 30 minutes. */
export const DEFAULT_PRICE_WINDOW_SECONDS = 1800;

/** What the controller read from the pool for the fair-price check. */
export type PoolPriceState =
  | { readonly kind: 'ticks'; readonly currentTick: number; readonly meanTick: number }
  /** The pool keeps too little history for the window (`observe` reverted, e.g. "OLD"). */
  | { readonly kind: 'no_history' }
  | { readonly kind: 'unavailable' };

/** The configured window, or the default when unset. Invalid values give null. */
export function priceWindowSeconds(policy: SpendingPolicy): number | null {
  const w = policy.swapPriceWindowSeconds ?? DEFAULT_PRICE_WINDOW_SECONDS;
  return Number.isInteger(w) && w >= 60 && w <= 86_400 ? w : null;
}

/**
 * The pool's current price must be close to its own time-weighted average. Pushing the price just
 * before the quote moves the current price at once but the average only slowly, so a quote taken
 * from a manipulated pool is refused here instead of becoming the basis of the minimum output.
 */
export function swapFairPriceCheck(state: PoolPriceState, policy: SpendingPolicy): CheckResult {
  const bps = policy.swapMaxPriceDeviationBps;
  const window = priceWindowSeconds(policy);
  if (bps === undefined || !Number.isInteger(bps) || bps < 0 || bps > 5_000 || window === null) {
    return c('swap_fair_price', 'fail', `The app has no valid fair-price setting, so swaps are switched off. ${NOT_SET_UP}`);
  }
  const span = window % 60 === 0 ? `${window / 60}-minute` : `${window}-second`;
  if (state.kind === 'no_history') {
    return c('swap_fair_price', 'fail', `The pool has too little price history to compare with its ${span} average, so the price cannot be confirmed as fair. Try again later.`);
  }
  if (state.kind === 'unavailable') {
    return c('swap_fair_price', 'fail', "Could not read the pool's price history, so ETHPS cannot confirm the price is fair. This is usually a brief network problem; try again.");
  }
  const distance = Math.abs(state.currentTick - state.meanTick);
  const percent = ((1.0001 ** distance - 1) * 100).toFixed(2);
  return distance <= maxTickDeviation(bps)
    ? c('swap_fair_price', 'pass', `The pool's price is within ${percent}% of its ${span} average (limit ${formatBps(bps)}).`)
    : c(
        'swap_fair_price',
        'fail',
        `The pool's price is ${percent}% away from its ${span} average (limit ${formatBps(bps)}). It may have been pushed just before this quote; try again later.`,
      );
}

function chainConfigured(chainId: number, configured: number): CheckResult {
  return chainId === configured
    ? c('chain_configured', 'pass', 'Proposal targets the configured network.')
    : c('chain_configured', 'fail', wrongChainMessage(chainId, configured));
}

function chainAllowed(chainId: number, policy: SpendingPolicy): CheckResult {
  return policy.allowedChainIds.includes(chainId)
    ? c('policy_chain_allowed', 'pass', 'Chain is permitted by policy.')
    : c('policy_chain_allowed', 'fail', `Chain ${chainId} is not one this app allows. Switch your wallet to the network this app is set up for, then ask again.`);
}

function approvalRequired(policy: SpendingPolicy): CheckResult {
  return policy.requireApproval
    ? c('approval_required', 'pass', 'Explicit user approval is required before the wallet is asked to sign.')
    : c('approval_required', 'fail', APPROVAL_NOT_REQUIRED);
}

export function formatBps(bps: number): string {
  return `${(bps / 100).toString()}%`;
}
