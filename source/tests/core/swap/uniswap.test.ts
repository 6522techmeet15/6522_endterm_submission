import { AbiCoder, Interface } from 'ethers';
import { describe, expect, it } from 'vitest';
import type { Address, Hex } from '../../../packages/core/wallet/types.js';
import {
  decodeAddress,
  decodeMeanTick,
  decodeQuoteAmountOut,
  decodeSlot0Tick,
  encodeGetPool,
  encodeObserve,
  encodeQuoteExactOutputSingle,
  encodeSwapExactInputSingle,
  encodeSwapExactOutputSingle,
  maxAmountIn,
  maxTickDeviation,
  minAmountOut,
} from '../../../packages/core/swap/uniswap.js';

const ROUTER = '0xcA8b49076D1A8039599e24979abf819af784c27a' as Address;

const WETH = '0x95bD8D42f30351685e96C62EDdc0d0613bf9a87A' as Address;
const TDAI = '0x2B15063A6F8a11d18404C801F295b1d19dCC8574' as Address;
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Address;

describe('minAmountOut', () => {
  it('subtracts the slippage and rounds down', () => {
    expect(minAmountOut(1000n, 50)).toBe(995n);
    expect(minAmountOut(999n, 50)).toBe(994n); // 994.005 -> 994: never more than the tolerance allows
    expect(minAmountOut(1000n, 0)).toBe(1000n);
  });

  it.each([-1, 10_000, 0.5, Number.NaN])('refuses slippage %s', (bps) => {
    expect(() => minAmountOut(1000n, bps)).toThrow(/basis points/);
  });
});

describe('encodeSwapExactInputSingle', () => {
  it('puts the recipient, minimum and deadline into the router call', () => {
    const data = encodeSwapExactInputSingle({
      tokenIn: WETH,
      tokenOut: TDAI,
      fee: 3000,
      recipient: USER,
      amountIn: 10n ** 17n,
      amountOutMinimum: 297n,
      deadline: 1_900_000_000n,
    });
    const router = new Interface([
      'function multicall(uint256 deadline, bytes[] data)',
      'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params)',
    ]);
    const outer = router.decodeFunctionData('multicall', data);
    expect(outer.deadline).toBe(1_900_000_000n);
    expect(outer.data).toHaveLength(1);
    const [p] = router.decodeFunctionData('exactInputSingle', outer.data[0]);
    expect(p.recipient).toBe(USER);
    expect(p.tokenIn).toBe(WETH);
    expect(p.tokenOut).toBe(TDAI);
    expect(p.amountIn).toBe(10n ** 17n);
    expect(p.amountOutMinimum).toBe(297n);
    expect(p.sqrtPriceLimitX96).toBe(0n);
  });
});

describe('encodeSwapExactInputSingle with unwrapping (token -> ETH)', () => {
  const router = new Interface([
    'function multicall(uint256 deadline, bytes[] data)',
    'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params)',
    'function unwrapWETH9(uint256 amountMinimum, address recipient)',
  ]);

  it('swaps into WETH held by the router, then unwraps at least the minimum to the user', () => {
    const data = encodeSwapExactInputSingle({
      tokenIn: TDAI,
      tokenOut: WETH,
      fee: 3000,
      recipient: ROUTER,
      amountIn: 100n * 10n ** 18n,
      amountOutMinimum: 33n * 10n ** 15n,
      deadline: 1_900_000_000n,
      unwrapWethTo: USER,
    });
    const outer = router.decodeFunctionData('multicall', data);
    expect(outer.deadline).toBe(1_900_000_000n);
    expect(outer.data).toHaveLength(2);
    const [p] = router.decodeFunctionData('exactInputSingle', outer.data[0]);
    expect(p.recipient).toBe(ROUTER);
    expect(p.tokenOut).toBe(WETH);
    expect(p.amountOutMinimum).toBe(33n * 10n ** 15n);
    const unwrap = router.decodeFunctionData('unwrapWETH9', outer.data[1]);
    expect(unwrap.amountMinimum).toBe(33n * 10n ** 15n);
    expect(unwrap.recipient).toBe(USER);
  });

  it('adds no unwrap call when the output is a token', () => {
    const data = encodeSwapExactInputSingle({ tokenIn: TDAI, tokenOut: WETH, fee: 3000, recipient: USER, amountIn: 1n, amountOutMinimum: 1n, deadline: 1n });
    expect(router.decodeFunctionData('multicall', data).data).toHaveLength(1);
  });
});

describe('decodeQuoteAmountOut', () => {
  const good = AbiCoder.defaultAbiCoder().encode(['uint256', 'uint160', 'uint32', 'uint256'], [298n, 1n, 2n, 3n]) as Hex;

  it('reads amountOut from a well-formed quoter result', () => {
    expect(decodeQuoteAmountOut(good)).toBe(298n);
  });

  it.each([
    ['empty', '0x'],
    ['one word', good.slice(0, 66)],
    ['an extra word', `${good}${'00'.repeat(32)}`],
    ['non-hex', `0x${'zz'.repeat(128)}`],
  ])('rejects %s', (_label, data) => {
    expect(() => decodeQuoteAmountOut(data as Hex)).toThrow(/could not be read\. Try again/);
  });
});

describe('pool price reads (fair-price check)', () => {
  const pool = new Interface([
    'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
    'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
  ]);

  it('reads the current tick from slot0, including negative ticks', () => {
    const data = pool.encodeFunctionResult('slot0', [1n, -40170, 0, 1, 1, 0, true]) as Hex;
    expect(decodeSlot0Tick(data)).toBe(-40170);
    expect(() => decodeSlot0Tick('0x' as Hex)).toThrow(/could not be read\. Try again/);
  });

  it('computes the mean tick over the window, rounding toward negative infinity like OracleLibrary', () => {
    expect(encodeObserve(1800)).toBe(pool.encodeFunctionData('observe', [[1800, 0]]));
    const mean = (a: bigint, b: bigint, window: number) => decodeMeanTick(pool.encodeFunctionResult('observe', [[a, b], [0n, 0n]]) as Hex, window);
    expect(mean(0n, 1800n * 100n, 1800)).toBe(100);
    expect(mean(0n, -1800n * 100n, 1800)).toBe(-100);
    expect(mean(0n, -1801n, 1800)).toBe(-2); // -1.0006 rounds down to -2
    expect(mean(0n, 1801n, 1800)).toBe(1);
    expect(() => decodeMeanTick('0x' as Hex, 1800)).toThrow(/could not be read\. Try again/);
  });

  it('turns a price deviation in basis points into a tick distance (1 tick = 0.01%)', () => {
    expect(maxTickDeviation(200)).toBe(198);
    expect(maxTickDeviation(100)).toBe(99);
    expect(maxTickDeviation(0)).toBe(0);
  });

  it('encodes getPool on the factory', () => {
    const factory = new Interface(['function getPool(address, address, uint24) view returns (address)']);
    expect(encodeGetPool(WETH, TDAI, 3000)).toBe(factory.encodeFunctionData('getPool', [WETH, TDAI, 3000]));
    expect(decodeAddress(factory.encodeFunctionResult('getPool', [TDAI]) as Hex)).toBe(TDAI);
  });
});

describe('exact output', () => {
  const router = new Interface([
    'function multicall(uint256 deadline, bytes[] data)',
    'function exactOutputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountOut, uint256 amountInMaximum, uint160 sqrtPriceLimitX96) params)',
    'function unwrapWETH9(uint256 amountMinimum, address recipient)',
    'function refundETH()',
  ]);

  it('maxAmountIn adds the slippage and rounds up', () => {
    expect(maxAmountIn(1000n, 50)).toBe(1005n);
    expect(maxAmountIn(999n, 50)).toBe(1004n); // 1003.995 -> 1004: never below the tolerance
    expect(maxAmountIn(1000n, 0)).toBe(1000n);
    expect(() => maxAmountIn(1000n, 10_000)).toThrow(/basis points/);
  });

  it('quotes the input needed for an exact output', () => {
    const quoter = new Interface([
      'function quoteExactOutputSingle((address tokenIn, address tokenOut, uint256 amount, uint24 fee, uint160 sqrtPriceLimitX96) params)',
    ]);
    const [p] = quoter.decodeFunctionData('quoteExactOutputSingle', encodeQuoteExactOutputSingle({ tokenIn: WETH, tokenOut: TDAI, fee: 3000, amountOut: 300n }));
    expect(p.toObject()).toMatchObject({ tokenIn: WETH, tokenOut: TDAI, amount: 300n, fee: 3000n });
  });

  const base = { tokenIn: WETH, tokenOut: TDAI, fee: 3000, recipient: USER, amountOut: 300n, amountInMaximum: 101n, deadline: 1_900_000_000n };
  const calls = (data: Hex) => router.decodeFunctionData('multicall', data).data as string[];

  it('pays exactly amountOut for at most amountInMaximum, refunding unspent ETH when asked', () => {
    const [swap, refund] = calls(encodeSwapExactOutputSingle({ ...base, refundEth: true }));
    expect(router.decodeFunctionData('exactOutputSingle', swap!)[0].toObject()).toMatchObject({ recipient: USER, amountOut: 300n, amountInMaximum: 101n, sqrtPriceLimitX96: 0n });
    expect(router.parseTransaction({ data: refund! })?.name).toBe('refundETH');
    expect(calls(encodeSwapExactOutputSingle(base))).toHaveLength(1);
  });

  it('unwraps exactly amountOut of WETH to the user for ETH out', () => {
    const [, unwrap] = calls(encodeSwapExactOutputSingle({ ...base, tokenIn: TDAI, tokenOut: WETH, recipient: ROUTER, unwrapWethTo: USER }));
    expect(router.decodeFunctionData('unwrapWETH9', unwrap!).toObject()).toMatchObject({ amountMinimum: 300n, recipient: USER });
  });
});
