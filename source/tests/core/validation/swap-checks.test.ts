import { describe, expect, it } from 'vitest';
import type { Erc20ApproveIntent } from '../../../packages/core/intent/approve.js';
import type { SwapIntent } from '../../../packages/core/intent/swap.js';
import type { SpendingPolicy } from '../../../packages/core/permissions/policy.js';
import { TokenRegistry, type ListedToken } from '../../../packages/core/permissions/token-registry.js';
import { ANVIL_SWAP_TOKEN_ENTRY } from '../../../packages/shared/config/uniswap.js';
import { runApproveOfflineChecks, runSwapOfflineChecks, swapFairPriceCheck, swapPriceCheck, swapTokenInChecks } from '../../../packages/core/validation/swap-checks.js';

const tdai = (new TokenRegistry([ANVIL_SWAP_TOKEN_ENTRY]).resolve('TDAI') as { token: ListedToken }).token;
const policy: SpendingPolicy = { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true, swapSlippageBps: 50 };
const ctx = { configuredChainId: 31337, swapConfigured: true, tokenIn: 'ETH' as const, tokenOut: tdai };
const ROUTER = '0xcA8b49076D1A8039599e24979abf819af784c27a';
const QUOTE = 298_802_094_311_970_964_947n;
const intent: SwapIntent = {
  schemaVersion: '1.0',
  kind: 'uniswap_swap',
  mode: 'exact_input',
  chainId: 31337,
  tokenIn: 'ETH',
  tokenOut: tdai.address,
  amountInRaw: (10n ** 17n).toString(),
  fee: 3000,
  quotedAmountOutRaw: QUOTE.toString(),
  slippageBps: 50,
  minAmountOutRaw: ((QUOTE * 9950n) / 10_000n).toString(),
  deadline: 1_900_000_000,
};

const status = (checks: ReturnType<typeof runSwapOfflineChecks>, id: string) => checks.find((x) => x.id === id)?.status;
const failures = (checks: ReturnType<typeof runSwapOfflineChecks>) => checks.filter((x) => x.status === 'fail').map((x) => x.id);

describe('runSwapOfflineChecks', () => {
  it('passes a swap built from the policy', () => {
    expect(failures(runSwapOfflineChecks(intent, policy, ctx))).toEqual([]);
  });

  it('refuses swaps when no slippage is configured', () => {
    const noSlippage: SpendingPolicy = { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true };
    expect(status(runSwapOfflineChecks(intent, noSlippage, ctx), 'swap_slippage')).toBe('fail');
  });

  it('fails a stored intent whose slippage or minimum is looser than the policy', () => {
    expect(status(runSwapOfflineChecks({ ...intent, slippageBps: 5000 }, policy, ctx), 'swap_slippage')).toBe('fail');
    expect(status(runSwapOfflineChecks({ ...intent, minAmountOutRaw: '1' }, policy, ctx), 'swap_min_out')).toBe('fail');
  });

  it('fails a zero minimum, which would accept any price', () => {
    expect(status(runSwapOfflineChecks({ ...intent, quotedAmountOutRaw: '0', minAmountOutRaw: '0' }, policy, ctx), 'swap_min_out')).toBe('fail');
  });

  it('applies the per-action ETH limit to the ETH paid', () => {
    expect(status(runSwapOfflineChecks({ ...intent, amountInRaw: (2n * 10n ** 18n).toString() }, policy, ctx), 'policy_spending_limit')).toBe('fail');
  });

  it('fails an unlisted output token and a network without a trusted Uniswap deployment', () => {
    expect(status(runSwapOfflineChecks(intent, policy, { ...ctx, tokenOut: undefined }), 'token_trusted')).toBe('fail');
    expect(status(runSwapOfflineChecks(intent, policy, { ...ctx, swapConfigured: false }), 'swap_configured')).toBe('fail');
  });
});

describe('runSwapOfflineChecks for a token input', () => {
  const sell: SwapIntent = { ...intent, tokenIn: tdai.address, tokenOut: 'ETH', amountInRaw: (100n * 10n ** 18n).toString() };
  const sellCtx = { ...ctx, tokenIn: tdai, tokenOut: 'ETH' as const };

  it("passes within the token's cap and uses it instead of the ETH limit", () => {
    const checks = runSwapOfflineChecks(sell, policy, sellCtx);
    expect(failures(checks)).toEqual([]);
    expect(status(checks, 'policy_token_limit')).toBe('pass');
    expect(status(checks, 'policy_spending_limit')).toBeUndefined();
  });

  it("fails above the token's per-action cap (TDAI: 1000)", () => {
    const over = { ...sell, amountInRaw: (1001n * 10n ** 18n).toString() };
    expect(status(runSwapOfflineChecks(over, policy, sellCtx), 'policy_token_limit')).toBe('fail');
  });

  it('fails when the token paid is no longer on the trusted list', () => {
    expect(failures(runSwapOfflineChecks(sell, policy, { ...sellCtx, tokenIn: undefined }))).toContain('token_trusted');
  });
});

describe('swapTokenInChecks', () => {
  const amount = 100n;
  const ids = (balance: bigint | null, allowance: bigint | null) => Object.fromEntries(swapTokenInChecks(balance, allowance, amount, tdai).map((x) => [x.id, x.status]));

  it('needs a balance and a router allowance that cover the amount', () => {
    expect(ids(100n, 100n)).toEqual({ token_balance: 'pass', swap_allowance: 'pass' });
    expect(ids(99n, 100n)).toMatchObject({ token_balance: 'fail' });
    expect(ids(100n, 99n)).toMatchObject({ swap_allowance: 'fail' });
    expect(ids(null, null)).toEqual({ token_balance: 'fail', swap_allowance: 'fail' });
  });

  it('warns about an allowance larger than the swap, left over from an earlier approval', () => {
    expect(ids(100n, 2n ** 256n - 1n)).toMatchObject({ swap_allowance: 'warn' });
  });
});

describe('runApproveOfflineChecks', () => {
  const approve: Erc20ApproveIntent = {
    schemaVersion: '1.0',
    kind: 'erc20_approve',
    chainId: 31337,
    token: tdai.address,
    spender: ROUTER,
    amountRaw: (100n * 10n ** 18n).toString(),
    forSwap: { tokenOut: 'ETH' },
  };
  const actx = { configuredChainId: 31337, router: ROUTER, token: tdai };

  it('passes an exact approval of a listed token to the trusted router', () => {
    expect(failures(runApproveOfflineChecks(approve, policy, actx))).toEqual([]);
  });

  it('fails any other spender, and fails when no router is configured', () => {
    expect(failures(runApproveOfflineChecks({ ...approve, spender: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' }, policy, actx))).toEqual(['approve_spender']);
    expect(failures(runApproveOfflineChecks(approve, policy, { ...actx, router: undefined }))).toContain('swap_configured');
  });

  it("fails an unlimited or over-cap amount, a zero amount and an unlisted token", () => {
    expect(failures(runApproveOfflineChecks({ ...approve, amountRaw: (2n ** 256n - 1n).toString() }, policy, actx))).toEqual(['policy_token_limit']);
    expect(failures(runApproveOfflineChecks({ ...approve, amountRaw: '0' }, policy, actx))).toContain('amount_positive');
    expect(failures(runApproveOfflineChecks(approve, policy, { ...actx, token: undefined }))).toContain('token_trusted');
  });
});

describe('swapPriceCheck', () => {
  const min = BigInt(intent.minAmountOutRaw);
  it('passes at or above the approved minimum, fails below it or without a quote', () => {
    const sides = { tokenIn: 'ETH' as const, tokenOut: tdai };
    expect(swapPriceCheck(min, intent, sides).status).toBe('pass');
    expect(swapPriceCheck(min - 1n, intent, sides)).toMatchObject({ status: 'fail', message: expect.stringContaining('price moved') });
    expect(swapPriceCheck(null, intent, sides).status).toBe('fail');
  });
});

describe('swapFairPriceCheck', () => {
  const fair = { ...policy, swapMaxPriceDeviationBps: 200 };

  it('passes when the current price is within the allowed distance of the average', () => {
    expect(swapFairPriceCheck({ kind: 'ticks', currentTick: 1000, meanTick: 1000 }, fair).status).toBe('pass');
    expect(swapFairPriceCheck({ kind: 'ticks', currentTick: 1198, meanTick: 1000 }, fair).status).toBe('pass'); // 198 ticks = 2%
  });

  it('fails a current price pushed away from the average, in either direction', () => {
    expect(swapFairPriceCheck({ kind: 'ticks', currentTick: 1199, meanTick: 1000 }, fair)).toMatchObject({ status: 'fail', message: expect.stringContaining('30-minute average') });
    expect(swapFairPriceCheck({ kind: 'ticks', currentTick: -5000, meanTick: 0 }, fair).status).toBe('fail');
  });

  it('fails closed without price history, without a readable pool, or without a configured limit', () => {
    expect(swapFairPriceCheck({ kind: 'no_history' }, fair)).toMatchObject({ status: 'fail', message: expect.stringContaining('price history') });
    expect(swapFairPriceCheck({ kind: 'unavailable' }, fair).status).toBe('fail');
    expect(swapFairPriceCheck({ kind: 'ticks', currentTick: 0, meanTick: 0 }, policy)).toMatchObject({ status: 'fail', message: expect.stringContaining('no valid fair-price setting') });
  });
});

describe('exact-output swaps', () => {
  const QUOTED_IN = 10n ** 17n; // 0.1 ETH needed for exactly 298 TDAI
  const buy: SwapIntent = {
    schemaVersion: '1.0',
    kind: 'uniswap_swap',
    mode: 'exact_output',
    chainId: 31337,
    tokenIn: 'ETH',
    tokenOut: tdai.address,
    amountOutRaw: (298n * 10n ** 18n).toString(),
    fee: 3000,
    quotedAmountInRaw: QUOTED_IN.toString(),
    slippageBps: 50,
    maxAmountInRaw: ((QUOTED_IN * 10_050n + 9_999n) / 10_000n).toString(),
    deadline: 1_900_000_000,
  };

  it('passes a maximum built from the quote and the policy', () => {
    const checks = runSwapOfflineChecks(buy, policy, ctx);
    expect(failures(checks)).toEqual([]);
    expect(status(checks, 'swap_max_in')).toBe('pass');
    expect(status(checks, 'swap_min_out')).toBeUndefined();
  });

  it('fails a stored maximum looser than quote plus slippage', () => {
    expect(status(runSwapOfflineChecks({ ...buy, maxAmountInRaw: (QUOTED_IN * 2n).toString() }, policy, ctx), 'swap_max_in')).toBe('fail');
  });

  it('applies the spending limit to the maximum that can leave the wallet', () => {
    const big = { ...buy, quotedAmountInRaw: (10n ** 18n).toString(), maxAmountInRaw: ((10n ** 18n * 10_050n + 9_999n) / 10_000n).toString() };
    expect(status(runSwapOfflineChecks(big, policy, ctx), 'policy_spending_limit')).toBe('fail'); // 1.005 ETH > 1 ETH cap
  });

  it('re-quote: fails when the input needed now is above the approved maximum', () => {
    const sides = { tokenIn: 'ETH' as const, tokenOut: tdai };
    const max = BigInt(buy.maxAmountInRaw);
    expect(swapPriceCheck(max, buy, sides).status).toBe('pass');
    expect(swapPriceCheck(max + 1n, buy, sides)).toMatchObject({ status: 'fail', message: expect.stringContaining('price moved') });
  });
});
