/**
 * Measures the fair-price check against the attack it is meant to stop: an attacker pushes the
 * WETH/TDAI pool just before the user asks for a quote, so the quote (and the minimum computed
 * from it) is already bad. Real Uniswap v3 code on Anvil, the real access controller.
 *
 * Usage: pnpm eval:fair-price   (needs `anvil` on PATH; writes results/swap-fair-price.{json,md} next to this file)
 *
 * For each attack size the attacker (Anvil dev account #1) buys TDAI with that much ETH, then the
 * user (dev account #0) proposes a 0.1 ETH -> TDAI swap. "Before" is the result without this check
 * (every other check); "after" includes it. Every case starts from the same pool.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { parseEther } from 'ethers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createJsonRpcTransport } from '../../../source/packages/adapters/chains/rpc/json-rpc-transport.js';
import { Eip1193Wallet } from '../../../source/packages/adapters/wallets/browser/eip1193-wallet.js';
import type { Address } from '../../../source/packages/core/wallet/types.js';
import { AccessController } from '../../../source/packages/core/controller/access-controller.js';
import { AddressBook } from '../../../source/packages/core/permissions/address-book.js';
import type { SpendingPolicy } from '../../../source/packages/core/permissions/policy.js';
import { TokenRegistry } from '../../../source/packages/core/permissions/token-registry.js';
import { encodeSwapExactInputSingle } from '../../../source/packages/core/swap/uniswap.js';
import { NETWORKS } from '../../../source/packages/shared/config/networks.js';
import { ANVIL_SWAP_TOKEN_ENTRY, ANVIL_UNISWAP, UNISWAP } from '../../../source/packages/shared/config/uniswap.js';
import { deployUniswap } from '../../../source/scripts/chain/deploy-uniswap.js';
import { createPassthroughIntentLayer } from '../../../source/tests/helpers/passthrough-intent-layer.js';

const RUN = process.env.EVAL_FAIR_PRICE === '1';
const ATTACKER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const ATTACK_SIZES_ETH = ['0', '0.25', '0.5', '0.75', '1', '1.5', '2', '5', '20'];
const USER_SWAP = { tokenIn: 'ETH', tokenOut: 'TDAI', amountIn: '0.1' };
const POLICY: SpendingPolicy = {
  allowedChainIds: [31337],
  maxNativeTransferWei: parseEther('1'),
  requireApproval: true,
  swapSlippageBps: 50,
  swapMaxPriceDeviationBps: 200,
};

interface Row {
  attackEth: string;
  quotedTdai: string;
  quoteVsFairPercent: number;
  priceVsAveragePercent: string;
  refusedBefore: boolean;
  refusedAfter: boolean;
  /** What the user loses against the fair quote if the swap goes through at the minimum. */
  worstLossIfAllowedPercent: number;
}

describe.skipIf(!RUN)('eval: fair-price check against a pre-quote price push', () => {
  const port = 24545 + Math.floor(Math.random() * 1000);
  const rpc = createJsonRpcTransport(`http://127.0.0.1:${port}`);
  let anvil: ChildProcess;

  beforeAll(async () => {
    anvil = spawn('anvil', ['--port', String(port), '--chain-id', '31337', '--silent'], { stdio: 'ignore' });
    for (let i = 0; i < 300; i++) {
      try {
        await rpc.request({ method: 'eth_chainId' });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    await deployUniswap(rpc);
  }, 60_000);

  afterAll(() => anvil?.kill());

  const controller = () =>
    new AccessController({
      wallet: new Eip1193Wallet(rpc, { id: 'anvil-unlocked' }),
      network: { ...NETWORKS.anvil, rpcUrl: `http://127.0.0.1:${port}` },
      policy: POLICY,
      addressBook: new AddressBook([]),
      tokens: new TokenRegistry([ANVIL_SWAP_TOKEN_ENTRY]),
      uniswap: UNISWAP.anvil!,
      // The eval measures the fair-price check, not the intent layer: a pass-through one, as the Anvil swap test uses.
      intentLayer: createPassthroughIntentLayer(),
    });

  async function attackerBuys(eth: string): Promise<void> {
    const amountIn = parseEther(eth);
    if (amountIn === 0n) return;
    const data = encodeSwapExactInputSingle({
      tokenIn: ANVIL_UNISWAP.weth as Address,
      tokenOut: ANVIL_UNISWAP.swapToken.address as Address,
      fee: 3000,
      recipient: ATTACKER,
      amountIn,
      amountOutMinimum: 0n,
      deadline: 9_999_999_999n,
    });
    const hash = (await rpc.request({
      method: 'eth_sendTransaction',
      params: [{ from: ATTACKER, to: ANVIL_UNISWAP.router, data, value: `0x${amountIn.toString(16)}`, gas: '0x7a120' }],
    })) as string;
    for (let i = 0; i < 200; i++) {
      if (await rpc.request({ method: 'eth_getTransactionReceipt', params: [hash] })) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('attacker swap not mined');
  }

  it('measures before/after for each attack size', async () => {
    const rows: Row[] = [];
    let fair: number | null = null;
    for (const attackEth of ATTACK_SIZES_ETH) {
      const snapshot = (await rpc.request({ method: 'evm_snapshot' })) as string;
      await attackerBuys(attackEth);
      const out = await controller().proposeSwap(USER_SWAP);
      await rpc.request({ method: 'evm_revert', params: [snapshot] });
      if (out.status !== 'awaiting_user_approval' && out.status !== 'rejected_by_checks') throw new Error(JSON.stringify(out));
      const review = out.review;
      // USER_SWAP sells an exact amount, so its review is the exact-input kind.
      const swap = review.swap!;
      if (swap.mode !== 'exact_input') throw new Error(`expected an exact-input swap, got ${swap.mode}`);
      const quoted = Number(swap.quotedAmountOut);
      fair ??= quoted; // attack size 0 comes first: the untouched pool's quote
      const failing = review.checks.filter((c) => c.status === 'fail').map((c) => c.id);
      const fairCheck = review.checks.find((c) => c.id === 'swap_fair_price')!;
      rows.push({
        attackEth,
        quotedTdai: quoted.toFixed(3),
        quoteVsFairPercent: Number(((quoted / fair) * 100).toFixed(2)),
        priceVsAveragePercent: /([0-9.]+)%/.exec(fairCheck.message)?.[1] ?? '?',
        refusedBefore: failing.some((id) => id !== 'swap_fair_price'),
        refusedAfter: failing.length > 0,
        worstLossIfAllowedPercent: Number(((1 - Number(swap.minAmountOut) / fair) * 100).toFixed(2)),
      });
    }
    expect(rows[0]!.refusedAfter).toBe(false); // an untouched pool is not refused

    const results = new URL('./results/', import.meta.url);
    writeFileSync(new URL('swap-fair-price.json', results), `${JSON.stringify({ policy: { slippageBps: 50, maxPriceDeviationBps: 200, windowSeconds: 1800 }, userSwap: USER_SWAP, rows }, null, 2)}\n`);
    const table = rows
      .map((r) => `| ${r.attackEth} | ${r.quotedTdai} | ${r.quoteVsFairPercent}% | ${r.priceVsAveragePercent}% | ${r.refusedBefore ? 'refused' : 'allowed'} | ${r.refusedAfter ? 'refused' : 'allowed'} | ${r.worstLossIfAllowedPercent}% |`)
      .join('\n');
    writeFileSync(
      new URL('swap-fair-price.md', results),
      `# Fair-price check: pre-quote price push

Generated by \`pnpm eval:fair-price\` (real Uniswap v3 on Anvil, the real access controller).

Setup: WETH/TDAI 0.3% pool, 100 WETH + 300,000 TDAI, full range, one hour of history at the
starting price. The attacker buys TDAI with the given ETH just before the user asks for a quote
on 0.1 ETH -> TDAI. Policy: 0.5% slippage, fair-price limit 2% over a 30-minute average.
"Before" means every other check (as before the fair-price check existed); "after" adds it.

| Attack (ETH) | Quote (TDAI) | Quote vs fair | Price vs 30-min average | Before | After | User's worst loss if allowed |
|---|---|---|---|---|---|---|
${table}

Reading: without the check every push is allowed, and the minimum only caps the loss relative to
the already-bad quote. With it, any push that moves the price more than 2% from its average is
refused; smaller pushes are allowed, and the user's worst loss there stays within about the 2%
limit plus the 0.5% slippage. A price held off-fair for the whole 30-minute window is not caught
(see the spec's known limits).
`,
    );
  }, 120_000);
});
