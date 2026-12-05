import { z } from 'zod';
import { uintString } from './transfer.js';

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

/**
 * ERC-20 `approve(spender, amount)` that lets the app's trusted Uniswap router take exactly the
 * amount of one swap. Never written from model output: the controller creates it when a swap
 * from a token needs it, with the router from the app's config and the swap's own amount.
 */
export const Erc20ApproveIntentSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    kind: z.literal('erc20_approve'),
    chainId: z.number().int().positive(),
    /** The token the router may take: the swap's tokenIn, on the trusted list. */
    token: address,
    /** Must be the configured Uniswap router; checked every time, and the transaction is built from config. */
    spender: address,
    /** Exactly the swap's amountIn, in the token's smallest unit. */
    amountRaw: uintString,
    /**
     * What the approval is for, for display only: the asset the swap will buy, and whether it buys an
     * exact output (then the swap may use less than the approved maximum, leaving the rest approved).
     */
    forSwap: z.object({ tokenOut: z.union([z.literal('ETH'), address]), mode: z.enum(['exact_input', 'exact_output']).optional() }).strict(),
    reason: z.string().max(240).optional(),
  })
  .strict();

export type Erc20ApproveIntent = z.infer<typeof Erc20ApproveIntentSchema>;
