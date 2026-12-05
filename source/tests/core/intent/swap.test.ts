import { describe, expect, it } from 'vitest';
import { TokenRegistry } from '../../../packages/core/permissions/token-registry.js';
import { ANVIL_SWAP_TOKEN_ENTRY } from '../../../packages/shared/config/uniswap.js';
import { normalizeSwapProposal } from '../../../packages/core/intent/swap.js';

const TUSD = { symbol: 'TUSD', name: 'Test USD', address: '0x700b6A60ce7EaaEA56F065753d8dcB9653dbAD35', decimals: 6, maxTransfer: '1000' };
const tokens = new TokenRegistry([ANVIL_SWAP_TOKEN_ENTRY, TUSD]);
const ctx = { tokens, configuredChainId: 31337, nativeSymbol: 'ETH' };
const UNLISTED = '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc';
const ok = { tokenIn: 'ETH', tokenOut: 'TDAI', amountIn: '0.1' };

describe('normalizeSwapProposal', () => {
  it('turns tokens and an ETH amount into a request', () => {
    expect(normalizeSwapProposal(ok, ctx)).toMatchObject({
      kind: 'request',
      mode: 'exact_input',
      tokenIn: 'ETH',
      tokenOut: { symbol: 'TDAI', address: ANVIL_SWAP_TOKEN_ENTRY.address },
      amountInRaw: '100000000000000000',
      chainId: 31337,
    });
  });

  // Everything that decides where the output goes or what price is accepted belongs to the app.
  it.each([
    ['recipient', '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'],
    ['slippage', '50'],
    ['slippageBps', 5000],
    ['amountOutMinimum', '0'],
    ['minAmountOut', '0'],
    ['fee', 10000],
    ['router', UNLISTED],
    ['deadline', 9_999_999_999],
    ['approved', true],
  ])('rejects an agent-supplied %s', (field, value) => {
    expect(normalizeSwapProposal({ ...ok, [field]: value }, ctx)).toMatchObject({
      kind: 'invalid',
      code: 'INVALID_ARGUMENTS',
      message: expect.stringContaining('set by the app'),
    });
  });

  it('buys an exact amount when amountOut is given, in the bought token\'s decimals', () => {
    expect(normalizeSwapProposal({ tokenIn: 'ETH', tokenOut: 'TUSD', amountOut: '100' }, ctx)).toMatchObject({
      kind: 'request',
      mode: 'exact_output',
      tokenOut: { symbol: 'TUSD' },
      amountOutRaw: '100000000',
    });
    expect(normalizeSwapProposal({ tokenIn: 'TDAI', tokenOut: 'ETH', amountOut: '0.05' }, ctx)).toMatchObject({
      mode: 'exact_output',
      amountOutRaw: (5n * 10n ** 16n).toString(),
    });
    // TUSD has 6 decimals: a seventh is refused, never rounded.
    expect(normalizeSwapProposal({ tokenIn: 'ETH', tokenOut: 'TUSD', amountOut: '1.1234567' }, ctx)).toMatchObject({ kind: 'invalid', code: 'INVALID_ARGUMENTS' });
  });

  it('takes exactly one of amountIn and amountOut', () => {
    expect(normalizeSwapProposal({ ...ok, amountOut: '100' }, ctx)).toMatchObject({ kind: 'invalid', code: 'INVALID_ARGUMENTS', message: expect.stringContaining('not both') });
    expect(normalizeSwapProposal({ tokenIn: 'ETH', tokenOut: 'TDAI' }, ctx)).toMatchObject({
      kind: 'clarification',
      missing: ['amountIn'],
      questions: [expect.stringContaining('how much TDAI to receive')],
    });
    expect(normalizeSwapProposal({ tokenIn: 'ETH', tokenOut: 'TDAI', amountOut: '0' }, ctx)).toMatchObject({ kind: 'invalid', code: 'INVALID_ARGUMENTS' });
  });

  it('sells a listed token for ETH, with the amount in that token', () => {
    expect(normalizeSwapProposal({ tokenIn: 'TDAI', tokenOut: 'eth', amountIn: '100' }, ctx)).toMatchObject({
      kind: 'request',
      tokenIn: { symbol: 'TDAI' },
      tokenOut: 'ETH',
      amountInRaw: (100n * 10n ** 18n).toString(),
    });
  });

  it("swaps one listed token for another, using the input token's decimals", () => {
    expect(normalizeSwapProposal({ tokenIn: 'TUSD', tokenOut: 'TDAI', amountIn: '12.5' }, ctx)).toMatchObject({
      kind: 'request',
      tokenIn: { symbol: 'TUSD' },
      tokenOut: { symbol: 'TDAI' },
      amountInRaw: '12500000',
    });
    // TUSD has 6 decimals: a seventh is refused, never rounded.
    expect(normalizeSwapProposal({ tokenIn: 'TUSD', tokenOut: 'TDAI', amountIn: '1.1234567' }, ctx)).toMatchObject({ kind: 'invalid', code: 'INVALID_ARGUMENTS' });
  });

  it('refuses ETH for ETH and a token for itself', () => {
    expect(normalizeSwapProposal({ ...ok, tokenOut: 'eth' }, ctx)).toMatchObject({ kind: 'invalid', code: 'UNSUPPORTED_ACTION' });
    expect(normalizeSwapProposal({ tokenIn: 'TDAI', tokenOut: ANVIL_SWAP_TOKEN_ENTRY.address, amountIn: '1' }, ctx)).toMatchObject({
      kind: 'invalid',
      code: 'INVALID_ARGUMENTS',
    });
  });

  it('never sells a token outside the trusted list, and asks about an unknown symbol', () => {
    expect(normalizeSwapProposal({ tokenIn: UNLISTED, tokenOut: 'ETH', amountIn: '1' }, ctx)).toMatchObject({
      kind: 'invalid',
      message: expect.stringContaining('trusted token list'),
    });
    expect(normalizeSwapProposal({ tokenIn: 'USDC', tokenOut: 'ETH', amountIn: '1' }, ctx)).toMatchObject({
      kind: 'clarification',
      missing: ['tokenIn'],
      questions: [expect.stringContaining('TDAI')],
    });
  });

  it("accepts the network's own currency symbol as ETH", () => {
    expect(normalizeSwapProposal({ ...ok, tokenIn: 'SepoliaETH' }, { ...ctx, nativeSymbol: 'SepoliaETH' })).toMatchObject({ kind: 'request' });
  });

  it('never buys a token outside the trusted list, even by exact address', () => {
    expect(normalizeSwapProposal({ ...ok, tokenOut: UNLISTED }, ctx)).toMatchObject({
      kind: 'invalid',
      message: expect.stringContaining('trusted token list'),
    });
  });

  it('asks instead of guessing an unknown symbol, and lists what can be bought', () => {
    expect(normalizeSwapProposal({ ...ok, tokenOut: 'USDC' }, ctx)).toMatchObject({
      kind: 'clarification',
      missing: ['tokenOut'],
      questions: [expect.stringContaining('TDAI')],
    });
  });

  it('asks for every missing detail at once', () => {
    expect(normalizeSwapProposal({ tokenIn: 'ETH' }, ctx)).toMatchObject({ kind: 'clarification', missing: ['tokenOut', 'amountIn'] });
    expect(normalizeSwapProposal({}, ctx)).toMatchObject({ kind: 'clarification', missing: ['tokenIn', 'tokenOut', 'amountIn'] });
  });

  it.each(['0', '0.0', '-1', '1e18', '0.1234567890123456789', '1,000', ' ', '0x10'])('rejects amountIn %j', (amountIn) => {
    const out = normalizeSwapProposal({ ...ok, amountIn }, ctx);
    // Blank text counts as missing; everything else is malformed.
    expect(out.kind).toBe(amountIn.trim() === '' ? 'clarification' : 'invalid');
  });

  it.each([null, [], 'swap 0.1 ETH'])('rejects a non-object %j', (raw) => {
    expect(normalizeSwapProposal(raw, ctx)).toMatchObject({ kind: 'invalid' });
  });
});
