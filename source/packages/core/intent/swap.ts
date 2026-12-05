import { z } from 'zod';
import type { AccessLayerErrorCode } from '../../shared/errors/errors.js';
import { argumentIssue } from '../../shared/errors/errors.js';
import type { ListedToken, TokenRegistry } from '../permissions/token-registry.js';
import { parseTokenAmount, sanitizeUntrustedText } from '../tokens/erc20.js';
import { MAX_SLIPPAGE_BPS } from '../swap/uniswap.js';
import { uintString } from './transfer.js';

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
/** One side of a swap: the network's own currency, or a token contract on the trusted list. */
const swapAsset = z.union([z.literal('ETH'), address]);

const swapCommon = {
  schemaVersion: z.literal('1.0'),
  kind: z.literal('uniswap_swap'),
  chainId: z.number().int().positive(),
  tokenIn: swapAsset,
  tokenOut: swapAsset,
  /** Pool fee tier (3000 = 0.3%), the one whose quote was best. */
  fee: z.number().int().positive(),
  slippageBps: z.number().int().min(0).max(MAX_SLIPPAGE_BPS),
  /** Unix seconds; the router reverts after it. */
  deadline: z.number().int().positive(),
  reason: z.string().max(240).optional(),
};

/**
 * Uniswap v3 swap, single pool: ETH -> token, token -> ETH or token -> token. Every field except
 * `reason` is set by trusted code: the quote comes from the Uniswap quoter, the slippage from the
 * app's policy, and the deadline from the chain's clock. The output always goes to the sender, so
 * there is no recipient field at all.
 *
 * - exact_input: spend exactly `amountInRaw`, receive at least `minAmountOutRaw`.
 * - exact_output: receive exactly `amountOutRaw`, spend at most `maxAmountInRaw`.
 */
export const SwapIntentSchema = z
  .discriminatedUnion('mode', [
    z
      .object({
        ...swapCommon,
        mode: z.literal('exact_input'),
        /** Amount paid, in tokenIn's smallest unit (wei for ETH). */
        amountInRaw: uintString,
        /** Quoter output at proposal time, in tokenOut's smallest unit. */
        quotedAmountOutRaw: uintString,
        /** `minAmountOut(quotedAmountOutRaw, slippageBps)`; the router reverts below it. */
        minAmountOutRaw: uintString,
      })
      .strict(),
    z
      .object({
        ...swapCommon,
        mode: z.literal('exact_output'),
        /** Amount received, in tokenOut's smallest unit. */
        amountOutRaw: uintString,
        /** Input the quoter said is needed at proposal time, in tokenIn's smallest unit. */
        quotedAmountInRaw: uintString,
        /** `maxAmountIn(quotedAmountInRaw, slippageBps)`; the router reverts above it. */
        maxAmountInRaw: uintString,
      })
      .strict(),
  ])
  .refine((s) => s.tokenIn !== 'ETH' || s.tokenOut !== 'ETH', 'A swap needs a token on at least one side.')
  .refine((s) => s.tokenIn.toLowerCase() !== s.tokenOut.toLowerCase(), 'A swap needs two different assets.');

export type SwapIntent = z.infer<typeof SwapIntentSchema>;

/** The most of tokenIn that can leave the wallet: the exact input, or the approved maximum. */
export const swapMaxIn = (intent: SwapIntent): string => (intent.mode === 'exact_input' ? intent.amountInRaw : intent.maxAmountInRaw);

/** The least of tokenOut the user accepts: the approved minimum, or the exact output. */
export const swapMinOut = (intent: SwapIntent): string => (intent.mode === 'exact_input' ? intent.minAmountOutRaw : intent.amountOutRaw);

/**
 * Arguments an agent may pass to `check_swap` / `propose_swap`. Untrusted. Strict: a recipient,
 * slippage, minimum output, fee tier, router or deadline is rejected, because the app sets them.
 */
export const SwapProposalArgsSchema = z
  .object({
    /** "ETH" (or the network's currency symbol), or a token on the app's trusted list. */
    tokenIn: z.string().max(64).optional(),
    /** "ETH", or a label / 0x address of a token on the app's trusted list. */
    tokenOut: z.string().max(64).optional(),
    /** Human amount of tokenIn to spend, such as "0.1" ETH or "100" USDC. */
    amountIn: z.string().max(80).optional(),
    /** Instead of amountIn: human amount of tokenOut to receive exactly, such as "100" USDC. */
    amountOut: z.string().max(80).optional(),
    chainId: z.number().int().optional(),
    reason: z.string().max(240).optional(),
  })
  .strict();

const SET_BY_APP =
  'Swap arguments are tokenIn, tokenOut, amountIn or amountOut, and an optional reason. The recipient (always the user), slippage, minimum output, fee tier, router and deadline are set by the app and cannot be given.';

/** One side of a normalised swap: the network's currency, or a token from the trusted list. */
export type SwapAsset = 'ETH' | ListedToken;

export type NormalizedSwap =
  | ({
      readonly kind: 'request';
      readonly tokenIn: SwapAsset;
      readonly tokenOut: SwapAsset;
      readonly chainId: number;
      readonly reason?: string;
    } & ({ readonly mode: 'exact_input'; readonly amountInRaw: string } | { readonly mode: 'exact_output'; readonly amountOutRaw: string }))
  | { readonly kind: 'clarification'; readonly missing: readonly ('tokenIn' | 'tokenOut' | 'amountIn')[]; readonly questions: readonly string[] }
  | { readonly kind: 'invalid'; readonly code: AccessLayerErrorCode; readonly message: string; readonly details: readonly string[] };

export interface NormalizeSwapContext {
  readonly tokens: TokenRegistry;
  readonly configuredChainId: number;
  /** The network's own currency symbol (for example "SepoliaETH"); treated as ETH. */
  readonly nativeSymbol?: string;
}

const invalid = (code: AccessLayerErrorCode, message: string, details: readonly string[] = []): NormalizedSwap => ({
  kind: 'invalid',
  code,
  message,
  details,
});

/** The intent's form of an asset: "ETH" or the token's address. */
export const assetId = (asset: SwapAsset): string => (asset === 'ETH' ? 'ETH' : asset.address);

/**
 * Deterministically turns untrusted agent arguments into a swap request (assets and amount only),
 * a clarification, or an error. Never guesses: a missing token or amount is a question for the
 * user, and only ETH or tokens on the trusted list can be swapped, on either side.
 */
export function normalizeSwapProposal(raw: unknown, ctx: NormalizeSwapContext): NormalizedSwap {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return invalid('INVALID_ARGUMENTS', 'Swap proposal must be a JSON object.');
  }
  const parsed = SwapProposalArgsSchema.safeParse(raw);
  if (!parsed.success) {
    return invalid(
      'INVALID_ARGUMENTS',
      `Swap proposal does not match the expected schema. ${SET_BY_APP}`,
      parsed.error.issues.map((i) => argumentIssue(i)),
    );
  }
  const args = parsed.data;
  const isNative = (text: string) =>
    text.toUpperCase() === 'ETH' || (ctx.nativeSymbol !== undefined && text.toUpperCase() === ctx.nativeSymbol.toUpperCase());
  const listedLabels = () => ['ETH', ...ctx.tokens.list().map((t) => t.symbol)].join(', ');

  const missing: ('tokenIn' | 'tokenOut' | 'amountIn')[] = [];
  const questions: string[] = [];

  /** Resolves one side. Returns undefined after recording a question, or an error to return. */
  const resolveSide = (field: 'tokenIn' | 'tokenOut', text: string | undefined, verb: string): SwapAsset | NormalizedSwap | undefined => {
    const value = text?.trim();
    if (!value) {
      missing.push(field);
      questions.push(`Which token should be ${verb}? Swaps can use: ${listedLabels()}.`);
      return undefined;
    }
    if (isNative(value)) return 'ETH';
    const resolved = ctx.tokens.resolve(value);
    if (resolved.status === 'invalid_address') {
      return invalid('INVALID_ARGUMENTS', `${field} is not a valid Ethereum address (bad length, characters or EIP-55 checksum).`);
    }
    if (resolved.status === 'unlisted_address') {
      return invalid(
        'INVALID_ARGUMENTS',
        `Swaps can only use ETH and tokens on the app's trusted token list (${listedLabels()}). This contract is not on it; an unknown token may be a worthless imitation.`,
      );
    }
    if (resolved.status === 'unknown_symbol') {
      missing.push(field);
      questions.push(
        `"${sanitizeUntrustedText(resolved.value)}" is not on the app's trusted token list. Swaps can use: ${listedLabels()}. Ask the user which one they mean.`,
      );
      return undefined;
    }
    return resolved.token;
  };
  const isError = (v: SwapAsset | NormalizedSwap | undefined): v is NormalizedSwap => typeof v === 'object' && 'kind' in v;

  const tokenIn = resolveSide('tokenIn', args.tokenIn, 'paid in');
  if (isError(tokenIn)) return tokenIn;
  const tokenOut = resolveSide('tokenOut', args.tokenOut, 'bought');
  if (isError(tokenOut)) return tokenOut;

  if (tokenIn === 'ETH' && tokenOut === 'ETH') return invalid('UNSUPPORTED_ACTION', 'Swapping ETH for ETH is not a swap; one side must be a token.');
  if (tokenIn !== undefined && tokenOut !== undefined && assetId(tokenIn).toLowerCase() === assetId(tokenOut).toLowerCase()) {
    return invalid('INVALID_ARGUMENTS', 'tokenIn and tokenOut are the same token.');
  }

  if (args.amountIn?.trim() && args.amountOut?.trim()) {
    return invalid('INVALID_ARGUMENTS', 'Give amountIn (how much to spend) or amountOut (how much to receive exactly), not both.');
  }
  // Exact output when the user named what to receive; otherwise exact input.
  const exactOutput = Boolean(args.amountOut?.trim());
  const amountText = (exactOutput ? args.amountOut : args.amountIn)?.trim();
  const side = exactOutput ? tokenOut : tokenIn;
  let amountRaw: string | undefined;
  if (!amountText) {
    missing.push('amountIn');
    const spend = tokenIn && tokenIn !== 'ETH' ? tokenIn.symbol : tokenIn === 'ETH' ? 'ETH' : 'of the token paid';
    const receive = tokenOut && tokenOut !== 'ETH' ? tokenOut.symbol : tokenOut === 'ETH' ? 'ETH' : 'of the token bought';
    questions.push(`How much ${spend} to spend, or how much ${receive} to receive?`);
  } else if (side !== undefined) {
    const decimals = side === 'ETH' ? 18 : side.decimals;
    const unit = side === 'ETH' ? 'ETH' : side.symbol;
    const field = exactOutput ? 'amountOut' : 'amountIn';
    const amount = parseTokenAmount(amountText, decimals);
    if (amount === null) {
      return invalid('INVALID_ARGUMENTS', `${field} must be a plain non-negative ${unit} amount with at most ${decimals} decimals, such as "0.1".`);
    }
    if (amount === 0n) return invalid('INVALID_ARGUMENTS', `${field} must be greater than zero.`);
    amountRaw = amount.toString();
  } else if (parseTokenAmount(amountText, 18) === null) {
    // The token is still unknown; at least refuse text that is not a number at all.
    return invalid('INVALID_ARGUMENTS', 'The amount must be a plain non-negative number, such as "0.1".');
  }

  if (missing.length > 0 || tokenIn === undefined || tokenOut === undefined || amountRaw === undefined) {
    return { kind: 'clarification', missing, questions };
  }
  // The model may state a chain, but only to be compared with the configured one; never to select it.
  const chainId = args.chainId ?? ctx.configuredChainId;
  const amount = exactOutput ? { mode: 'exact_output' as const, amountOutRaw: amountRaw } : { mode: 'exact_input' as const, amountInRaw: amountRaw };
  return { kind: 'request', tokenIn, tokenOut, chainId, ...amount, ...(args.reason !== undefined ? { reason: args.reason } : {}) };
}
