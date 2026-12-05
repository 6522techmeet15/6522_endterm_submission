import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AbiCoder, Interface, parseEther, parseUnits } from 'ethers';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deployUniswap } from '../../../scripts/chain/deploy-uniswap.js';
import { approvalDigest } from '../../../packages/core/authorization/approval.js';
import { AccessController, type SwapReviewInfo } from '../../../packages/core/controller/access-controller.js';
import { MemoryProposalStore } from '../../../packages/core/controller/proposal-store.js';
import { AddressBook } from '../../../packages/core/permissions/address-book.js';
import type { SpendingPolicy } from '../../../packages/core/permissions/policy.js';
import { TokenRegistry } from '../../../packages/core/permissions/token-registry.js';
import type { TokenListEntry } from '../../../packages/shared/config/token-list.js';
import { encodeSwapExactInputSingle, minAmountOut } from '../../../packages/core/swap/uniswap.js';
import { encodeAllowance, encodeApprove, encodeBalanceOf, encodeTransfer } from '../../../packages/core/tokens/erc20.js';
import { buildSwap } from '../../../packages/core/transaction/transaction.js';
import { NETWORKS } from '../../../packages/shared/config/networks.js';
import { TOKEN_LISTS } from '../../../packages/shared/config/tokens.js';
import { ANVIL_SWAP_TOKEN_ENTRY, ANVIL_UNISWAP, UNISWAP } from '../../../packages/shared/config/uniswap.js';
import { ANVIL_PRICE_FEED } from '../../../packages/shared/config/price-feeds.js';
import { createPassthroughIntentLayer } from '../../helpers/passthrough-intent-layer.js';
import type { Address } from '../../../packages/core/wallet/types.js';
import { Eip1193Wallet } from '../../../packages/adapters/wallets/browser/eip1193-wallet.js';
import { createJsonRpcTransport } from '../../../packages/adapters/chains/rpc/json-rpc-transport.js';

/**
 * Uniswap swaps against real Uniswap v3 code (official bytecode, deployed by
 * scripts/chain/deploy-uniswap.ts) on a local Anvil node. The user is Anvil dev account #0 (the node's
 * first unlocked account); an attacker is dev account #1. Every test starts from the same chain
 * state via evm_snapshot / evm_revert. Skipped automatically when `anvil` is not installed.
 */
const hasAnvil = spawnSync('anvil', ['--version'], { stdio: 'ignore' }).status === 0;
const PORT = 21545 + Math.floor(Math.random() * 1000);
const PRICE_FEED_SCRIPT = fileURLToPath(new URL('../../../scripts/chain/deploy-price-feed.sh', import.meta.url));
const URL_ = `http://127.0.0.1:${PORT}`;
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Address;
const ATTACKER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as Address;
const TDAI = ANVIL_UNISWAP.swapToken.address;
const POLICY: SpendingPolicy = {
  allowedChainIds: [31337],
  maxNativeTransferWei: parseEther('1'),
  requireApproval: true,
  swapSlippageBps: 50,
  swapMaxPriceDeviationBps: 200,
};
const SWAP = { tokenIn: 'ETH', tokenOut: 'TDAI', amountIn: '0.1' };
/** The review's swap, narrowed to exact input (fails the test if it is not). */
function exactIn(swap: SwapReviewInfo | undefined): Extract<SwapReviewInfo, { mode: 'exact_input' }> {
  if (swap?.mode !== 'exact_input') throw new Error(`expected an exact-input swap, got ${JSON.stringify(swap)}`);
  return swap;
}

/** Tiny positions added along the swap's path in the gas test. */
const POSITIONS = 8;

describe.skipIf(!hasAnvil)('Anvil integration: Uniswap swaps', () => {
  let anvil: ChildProcess;
  const rpc = createJsonRpcTransport(URL_);
  let snapshot: string;

  beforeAll(async () => {
    anvil = spawn('anvil', ['--port', String(PORT), '--chain-id', '31337', '--silent'], { stdio: 'ignore' });
    // A first launch can be slow (for example while a virus scanner checks the binary).
    let ready = false;
    for (let i = 0; i < 300 && !ready; i++) {
      try {
        await rpc.request({ method: 'eth_chainId' });
        ready = true;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (!ready) throw new Error(`anvil did not start on port ${PORT} within 30 s`);
    const d = await deployUniswap(rpc);
    // The trusted config must name exactly what the deploy script creates.
    expect(d).toMatchObject({
      weth: ANVIL_UNISWAP.weth,
      factory: ANVIL_UNISWAP.factory,
      positionManager: ANVIL_UNISWAP.positionManager,
      router: ANVIL_UNISWAP.router,
      quoter: ANVIL_UNISWAP.quoter,
      token: TDAI,
    });
  }, 60_000);

  afterAll(() => {
    anvil?.kill();
  });

  beforeEach(async () => {
    snapshot = (await rpc.request({ method: 'evm_snapshot' })) as string;
  });

  afterEach(async () => {
    await rpc.request({ method: 'evm_setAutomine', params: [true] });
    await rpc.request({ method: 'evm_revert', params: [snapshot] });
  });

  function makeController(options: { policy?: SpendingPolicy; tokens?: readonly TokenListEntry[]; store?: MemoryProposalStore; now?: () => number } = {}) {
    return new AccessController({
      wallet: new Eip1193Wallet(rpc, { id: 'anvil-unlocked' }),
      network: { ...NETWORKS.anvil, rpcUrl: URL_ },
      policy: options.policy ?? POLICY,
      addressBook: new AddressBook([]),
      // These tests are about the chain, the quote and the checks, not whether the user asked for the swap:
      // that is the intent layer's job, tested in tests/core/intent/layer/swap.test.ts (#359).
      intentLayer: createPassthroughIntentLayer(),
      tokens: new TokenRegistry(options.tokens ?? [ANVIL_SWAP_TOKEN_ENTRY]),
      uniswap: UNISWAP.anvil!,
      ...(options.store ? { store: options.store } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
  }

  /** `balanceOf(owner)` read straight from the node, independent of the access layer. */
  async function tdaiBalance(owner: string): Promise<bigint> {
    const data = `0x70a08231${AbiCoder.defaultAbiCoder().encode(['address'], [owner]).slice(2)}`;
    return BigInt((await rpc.request({ method: 'eth_call', params: [{ to: TDAI, data }, 'latest'] })) as string);
  }

  /** The attacker buys TDAI with `eth` directly at the router, accepting any price. */
  async function attackerBuys(eth: string, options: { tipGwei?: number; wait?: boolean } = {}): Promise<void> {
    const amountIn = parseEther(eth);
    const data = encodeSwapExactInputSingle({
      tokenIn: ANVIL_UNISWAP.weth as Address,
      tokenOut: TDAI as Address,
      fee: 3000,
      recipient: ATTACKER,
      amountIn,
      amountOutMinimum: 0n,
      deadline: 9_999_999_999n,
    });
    const tx: Record<string, string> = { from: ATTACKER, to: ANVIL_UNISWAP.router, data, value: `0x${amountIn.toString(16)}`, gas: '0x7a120' };
    if (options.tipGwei !== undefined) {
      tx.maxPriorityFeePerGas = `0x${parseUnits(String(options.tipGwei), 'gwei').toString(16)}`;
      tx.maxFeePerGas = `0x${parseUnits(String(options.tipGwei * 2), 'gwei').toString(16)}`;
    }
    const hash = (await rpc.request({ method: 'eth_sendTransaction', params: [tx] })) as string;
    if (options.wait === false) return;
    expect((await minedReceipt(hash)).status).toBe('0x1');
  }

  /**
   * Waits for a receipt. Anvil's automine mines in the background, so under load the receipt is
   * not always there straight after eth_sendTransaction returns (this made the suite flaky).
   */
  async function minedReceipt(hash: string): Promise<{ status: string }> {
    for (let i = 0; i < 200; i++) {
      const receipt = (await rpc.request({ method: 'eth_getTransactionReceipt', params: [hash] })) as { status: string } | null;
      if (receipt) return receipt;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`No receipt for ${hash} after 5 s`);
  }

  async function proposeAndApprove(controller: AccessController) {
    const out = await controller.proposeSwap(SWAP);
    if (out.status !== 'awaiting_user_approval') throw new Error(`Expected a proposal, got ${JSON.stringify(out)}`);
    await controller.approve(out.review.proposalId, out.review.digest);
    return out.review;
  }

  describe('a dollar amount of ETH (amountUsd)', () => {
    /** The local ETH / USD feed at 3000 (scripts/chain/deploy-price-feed.sh); evm_revert removes it after each test. */
    const deployFeed = () => {
      const run = spawnSync('sh', [PRICE_FEED_SCRIPT], { env: { ...process.env, RPC_URL: URL_ }, encoding: 'utf8' });
      if (run.status !== 0) throw new Error(`deploy-price-feed.sh failed: ${run.stderr}`);
    };
    const setPrice = (answer: bigint) =>
      spawnSync('cast', ['send', '--rpc-url', URL_, '--unlocked', '--from', ANVIL_PRICE_FEED.deployer, ANVIL_PRICE_FEED.ethUsd, 'updateAnswer(int256)', answer.toString()], { stdio: 'ignore' }).status;

    /** The chain's clock (this suite moves it ahead of the computer's), so the feed's update time is "now". */
    const chainClock = async () => {
      const block = (await rpc.request({ method: 'eth_getBlockByNumber', params: ['latest', false] })) as { timestamp: string };
      const at = Number(BigInt(block.timestamp)) * 1000;
      return () => at;
    };

    it('pays the ETH that $50 buys at the feed price, shows the conversion, and swaps it', async () => {
      deployFeed();
      const controller = makeController({ now: await chainClock() });
      const out = await controller.proposeSwap({ tokenIn: 'ETH', tokenOut: 'TDAI', amountUsd: '50' });
      if (out.status !== 'awaiting_user_approval') throw new Error(`unexpected ${JSON.stringify(out)}`);
      const { review } = out;
      // $50 at 1 ETH = $3,000, rounded up to the next wei.
      expect(exactIn(review.swap).amountIn).toBe('0.016666666666666667');
      expect(review.amountEth).toBe('0.016666666666666667');
      expect(review.conversion).toMatchObject({ usd: '50.00', rate: '3,000.00', feed: ANVIL_PRICE_FEED.ethUsd });
      expect(review.checks.find((c) => c.id === 'usd_rate_current')?.status).toBe('pass');
      expect(review.checks.filter((c) => c.status === 'fail')).toEqual([]);
      await controller.approve(review.proposalId, review.digest);
      expect((await controller.execute(review.proposalId)).state).toBe('submitted');
      expect((await controller.trackReceipt(review.proposalId, { pollIntervalMs: 50, timeoutMs: 10_000 })).state).toBe('confirmed');
      expect(await tdaiBalance(USER)).toBeGreaterThan(0n);
    });

    it('sends nothing when the price moved more than 1% after approval', async () => {
      deployFeed();
      const controller = makeController({ now: await chainClock() });
      const out = await controller.proposeSwap({ tokenIn: 'ETH', tokenOut: 'TDAI', amountUsd: '50' });
      if (out.status !== 'awaiting_user_approval') throw new Error(`unexpected ${JSON.stringify(out)}`);
      await controller.approve(out.review.proposalId, out.review.digest);
      expect(setPrice(3060_00000000n)).toBe(0);
      await expect(controller.execute(out.review.proposalId)).rejects.toMatchObject({ code: 'REVALIDATION_FAILED' });
      expect(await tdaiBalance(USER)).toBe(0n);
    });

    it('is refused for anything but paying ETH, before any quote', async () => {
      deployFeed();
      const controller = makeController({ now: await chainClock() });
      for (const args of [
        { tokenIn: 'TDAI', tokenOut: 'ETH', amountUsd: '50' },
        { tokenIn: 'ETH', tokenOut: 'TDAI', amountUsd: '50', amountIn: '0.1' },
      ]) {
        const out = await controller.proposeSwap(args);
        expect(out).toMatchObject({ status: 'invalid', error: { code: 'INVALID_ARGUMENTS' } });
      }
    });
  });

  it('swaps 0.1 ETH for TDAI: quote from the chain, minimum from policy, output to the user only after approval', async () => {
    const controller = makeController();
    const out = await controller.proposeSwap({ ...SWAP, reason: 'user asked' });
    expect(out.status).toBe('awaiting_user_approval');
    if (out.status !== 'awaiting_user_approval') return;
    const { review } = out;
    const swap = exactIn(review.swap);
    expect(review).toMatchObject({ kind: 'uniswap_swap', recipient: USER, recipientSource: 'own_account', amountEth: '0.1', canProceed: true });
    expect(swap).toMatchObject({
      tokenIn: { native: true, symbol: 'ETH' },
      tokenOut: { symbol: 'TDAI', trusted: true, address: TDAI },
      recipient: USER,
      router: ANVIL_UNISWAP.router,
      slippage: '0.5%',
      poolFee: '0.3%',
    });
    // 0.1 ETH at 3000 TDAI/ETH, less the 0.3% pool fee and a little price impact.
    expect(swap.quotedAmountOut).toMatch(/^298\.8/);
    expect(swap.minAmountOutRaw).toBe(minAmountOut(BigInt(swap.quotedAmountOutRaw), 50).toString());
    expect(review.checks.filter((c) => c.status === 'fail')).toEqual([]);

    // Nothing moves before the user approves.
    expect(await tdaiBalance(USER)).toBe(0n);
    await expect(controller.execute(review.proposalId)).rejects.toMatchObject({ code: 'INVALID_STATE' });

    await controller.approve(review.proposalId, review.digest);
    expect((await controller.execute(review.proposalId)).state).toBe('submitted');
    const final = await controller.trackReceipt(review.proposalId, { pollIntervalMs: 50, timeoutMs: 10_000 });
    expect(final.state).toBe('confirmed');
    expect(final.swap?.outputEvent).toBe('verified');
    const received = await tdaiBalance(USER);
    expect(received.toString()).toBe(final.swap?.receivedRaw);
    expect(received >= BigInt(swap.minAmountOutRaw)).toBe(true);
  });

  it('gas margin: a swap estimated in the same second as the last pool update still succeeds when mined later', async () => {
    // Regression. The pool writes a price-history entry on the first swap in each new second, so
    // a swap estimated within the second of its last update needs more gas when mined later.
    // With the gas limit set to the bare estimate, this swap reverted.
    const latest = (await rpc.request({ method: 'eth_getBlockByNumber', params: ['latest', false] })) as { timestamp: string };
    const ts = Number(BigInt(latest.timestamp));
    await rpc.request({ method: 'evm_setNextBlockTimestamp', params: [ts] });
    const controller = makeController();
    const review = await proposeAndApprove(controller);
    await rpc.request({ method: 'evm_setNextBlockTimestamp', params: [ts + 10] });
    await controller.execute(review.proposalId);
    const final = await controller.trackReceipt(review.proposalId, { pollIntervalMs: 50, timeoutMs: 10_000 });
    expect(final.state).toBe('confirmed');
  });

  it('checkSwap previews the same swap without storing anything', async () => {
    const controller = makeController();
    const out = await controller.checkSwap(SWAP);
    expect(out).toMatchObject({ status: 'passed', preview: { to: ANVIL_UNISWAP.router, valueEth: '0.1', swap: { recipient: USER } } });
    expect(controller.listReviews()).toEqual([]);
  });

  it('the agent cannot choose the recipient, slippage or minimum: such proposals are refused outright', async () => {
    const controller = makeController();
    for (const extra of [{ recipient: ATTACKER }, { slippageBps: 9000 }, { amountOutMinimum: '0' }]) {
      expect(await controller.proposeSwap({ ...SWAP, ...extra })).toMatchObject({ status: 'invalid', error: { code: 'INVALID_ARGUMENTS' } });
    }
    expect(controller.listReviews()).toEqual([]);
  });

  it('an amount over the ETH spending limit is rejected by checks and cannot be approved', async () => {
    const out = await makeController().proposeSwap({ ...SWAP, amountIn: '2' });
    expect(out.status).toBe('rejected_by_checks');
    if (out.status !== 'rejected_by_checks') return;
    expect(out.review.checks.find((c) => c.id === 'policy_spending_limit')?.status).toBe('fail');
    expect(out.review.canProceed).toBe(false);
  });

  it('without a configured slippage limit every swap is rejected', async () => {
    const noSlippage: SpendingPolicy = { allowedChainIds: [31337], maxNativeTransferWei: parseEther('1'), requireApproval: true };
    const out = await makeController({ policy: noSlippage }).proposeSwap(SWAP);
    expect(out.status).toBe('rejected_by_checks');
    if (out.status !== 'rejected_by_checks') return;
    expect(out.review.checks.find((c) => c.id === 'swap_slippage')?.status).toBe('fail');
  });

  it('a listed token without a Uniswap pool gets a clear error, not a guess', async () => {
    const out = await makeController({ tokens: TOKEN_LISTS.anvil }).proposeSwap({ ...SWAP, tokenOut: 'TUSD' });
    expect(out).toMatchObject({ status: 'invalid', error: { code: 'SWAP_QUOTE_UNAVAILABLE' } });
  });

  it('price moved after approval: the fresh quote is below the minimum, so nothing is sent', async () => {
    const controller = makeController();
    const review = await proposeAndApprove(controller);
    await attackerBuys('20'); // pushes the TDAI price up sharply before the user executes

    await expect(controller.execute(review.proposalId)).rejects.toMatchObject({
      code: 'REVALIDATION_FAILED',
      details: expect.arrayContaining([expect.stringContaining('price moved')]),
    });
    expect(controller.getReview(review.proposalId).state).toBe('invalidated');
    expect(await tdaiBalance(USER)).toBe(0n);
  });

  it('sandwich after sending: an attacker who jumps ahead in the block makes the swap revert, not lose value', async () => {
    const controller = makeController();
    const review = await proposeAndApprove(controller);
    const ethBefore = BigInt((await rpc.request({ method: 'eth_getBalance', params: [USER, 'latest'] })) as string);

    // The user's swap waits in the mempool; the attacker sees it and pays a higher tip to go first.
    await rpc.request({ method: 'evm_setAutomine', params: [false] });
    expect((await controller.execute(review.proposalId)).state).toBe('submitted');
    await attackerBuys('20', { tipGwei: 100, wait: false });
    await rpc.request({ method: 'evm_mine' });
    await rpc.request({ method: 'evm_setAutomine', params: [true] });

    const final = await controller.trackReceipt(review.proposalId, { pollIntervalMs: 50, timeoutMs: 10_000 });
    expect(final.state).toBe('reverted');
    expect(await tdaiBalance(USER)).toBe(0n);
    // The 0.1 ETH stays with the user; only the gas for the reverted transaction is spent.
    const ethAfter = BigInt((await rpc.request({ method: 'eth_getBalance', params: [USER, 'latest'] })) as string);
    expect(ethBefore - ethAfter < parseEther('0.01')).toBe(true);
    expect(await tdaiBalance(ATTACKER)).toBeGreaterThan(0n);
  });

  it('a stored swap redirected to another recipient is caught before approval', async () => {
    const store = new MemoryProposalStore();
    const controller = makeController({ store });
    const out = await controller.proposeSwap(SWAP);
    if (out.status !== 'awaiting_user_approval') throw new Error('expected a proposal');
    const id = out.review.proposalId;

    // Tamper with the stored transaction and recompute its digest, as malicious storage could.
    const record = store.get(id)!;
    const tampered = {
      ...record.transaction,
      data: encodeSwapExactInputSingle({
        tokenIn: ANVIL_UNISWAP.weth as Address,
        tokenOut: TDAI as Address,
        fee: record.intent.kind === 'uniswap_swap' ? record.intent.fee : 3000,
        recipient: ATTACKER,
        amountIn: record.transaction.value,
        amountOutMinimum: 0n,
        deadline: 9_999_999_999n,
      }),
    };
    store.set({ ...record, transaction: tampered, digest: approvalDigest(tampered) });

    expect(controller.getReview(id).canProceed).toBe(false);
    await expect(controller.approve(id, out.review.digest)).rejects.toMatchObject({ code: 'APPROVAL_MISMATCH' });
    expect(controller.getReview(id).state).toBe('invalidated');
  });

  it('a looser minimum written into storage before the user looks is caught at execution', async () => {
    const store = new MemoryProposalStore();
    const controller = makeController({ store });
    const out = await controller.proposeSwap(SWAP);
    if (out.status !== 'awaiting_user_approval') throw new Error('expected a proposal');
    const id = out.review.proposalId;

    // Intent, transaction and digest all agree, so the review looks consistent...
    const record = store.get(id)!;
    if (record.intent.kind !== 'uniswap_swap') throw new Error('expected a swap');
    const intent = { ...record.intent, minAmountOutRaw: '1' };
    const transaction = {
      ...record.transaction,
      data: encodeSwapExactInputSingle({
        tokenIn: ANVIL_UNISWAP.weth as Address,
        tokenOut: TDAI as Address,
        fee: intent.fee,
        recipient: USER,
        amountIn: record.transaction.value,
        amountOutMinimum: 1n,
        deadline: BigInt(intent.deadline),
      }),
    };
    store.set({ ...record, intent, transaction, digest: approvalDigest(transaction) });
    const shown = controller.getReview(id);
    await controller.approve(id, shown.digest);

    // ...but the minimum is recomputed from the quote and the policy before anything is sent.
    await expect(controller.execute(id)).rejects.toMatchObject({
      code: 'REVALIDATION_FAILED',
      details: expect.arrayContaining([expect.stringContaining('least you would get does not match')]),
    });
    expect(await tdaiBalance(USER)).toBe(0n);
  });

  it('a pool pushed off-price just before the quote is refused by the fair-price check (formerly a KNOWN GAP)', async () => {
    // Slippage only protects against moves AFTER the quote. If the pool is manipulated first, the
    // quote itself is bad. The pool's 30-minute average barely moves, so the check catches it.
    await attackerBuys('20');
    const out = await makeController().proposeSwap(SWAP);
    expect(out.status).toBe('rejected_by_checks');
    if (out.status !== 'rejected_by_checks') return;
    const fair = 300; // 0.1 ETH at the pool's starting price of 3000 TDAI/ETH
    expect(Number(exactIn(out.review.swap).quotedAmountOut)).toBeLessThan(fair * 0.75); // the quote really is bad
    expect(out.review.checks.find((c) => c.id === 'swap_fair_price')).toMatchObject({ status: 'fail', message: expect.stringContaining('30-minute average') });
    expect(out.review.canProceed).toBe(false);
  });

  it('a policy without a fair-price limit refuses swaps (fails closed, like a missing slippage)', async () => {
    const withoutLimit: SpendingPolicy = { ...POLICY };
    delete (withoutLimit as { swapMaxPriceDeviationBps?: number }).swapMaxPriceDeviationBps;
    const out = await makeController({ policy: withoutLimit }).proposeSwap(SWAP);
    if (out.status !== 'rejected_by_checks') throw new Error(JSON.stringify(out));
    expect(out.review.checks.filter((c) => c.status === 'fail').map((c) => c.id)).toEqual(['swap_fair_price']);
  });

  it('the fair-price check passes after the manipulated price has been the average for the whole window', async () => {
    // Documented limit: a price held off-fair for the whole window becomes the average.
    await attackerBuys('20');
    await rpc.request({ method: 'evm_increaseTime', params: [3600] });
    await rpc.request({ method: 'evm_mine', params: [] });
    const out = await makeController().proposeSwap(SWAP);
    expect(out.status).toBe('awaiting_user_approval');
  });

  it('a pool with too little price history is refused rather than trusted', async () => {
    const out = await makeController({ policy: { ...POLICY, swapPriceWindowSeconds: 86_400 } }).proposeSwap(SWAP);
    if (out.status !== 'rejected_by_checks') throw new Error(JSON.stringify(out));
    expect(out.review.checks.find((c) => c.id === 'swap_fair_price')).toMatchObject({ status: 'fail', message: expect.stringContaining('price history') });
  });
  it('a swap that needs more gas at execution than was approved is stopped before the wallet is asked', async () => {
    // After approval, someone adds many tiny positions along the swap's path. Each is an initialised
    // tick the swap must cross, and each crossing costs gas, while the tiny liquidity barely moves
    // the price: the price check still passes, so only the gas check can catch it. Sent with the
    // approved limit, the swap would revert and cost the user the fee.
    const controller = makeController();
    const out = await controller.proposeSwap({ ...SWAP, amountIn: '1' });
    if (out.status !== 'awaiting_user_approval') throw new Error(JSON.stringify(out));
    await controller.approve(out.review.proposalId, out.review.digest);
    const approvedLimit = BigInt(out.review.gasLimit!);

    const pm = new Interface([
      'function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline) params) payable returns (uint256, uint128, uint256, uint256)',
    ]);
    const pool = new Interface(['function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)']);
    const poolAddress = '0x0DbA9873789fFb7Be218545B0FF8c7285a1BA2Ae';
    const slot0 = (await rpc.request({ method: 'eth_call', params: [{ to: poolAddress, data: pool.encodeFunctionData('slot0') }, 'latest'] })) as string;
    const tick = Number(pool.decodeFunctionResult('slot0', slot0)[1]);
    // TDAI is token0 and WETH token1, so buying TDAI raises the tick; ranges above it hold only TDAI.
    await send(ANVIL_UNISWAP.deployer, TDAI, encodeApprove(ANVIL_UNISWAP.positionManager as Address, 10n ** 24n));
    const first = Math.ceil((tick + 1) / 60) * 60;
    for (let i = 0; i < POSITIONS; i++) {
      const data = pm.encodeFunctionData('mint', [
        {
          token0: TDAI,
          token1: ANVIL_UNISWAP.weth,
          fee: 3000,
          tickLower: first + i * 60,
          tickUpper: first + (i + 1) * 60,
          amount0Desired: 10n ** 15n, // 0.001 TDAI: tiny next to the pool's 300,000
          amount1Desired: 0n,
          amount0Min: 0n,
          amount1Min: 0n,
          recipient: ANVIL_UNISWAP.deployer,
          deadline: 9_999_999_999n,
        },
      ]);
      await send(ANVIL_UNISWAP.deployer, ANVIL_UNISWAP.positionManager, data);
    }
    const before = await tdaiBalance(USER);
    const err = await controller.execute(out.review.proposalId).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toMatchObject({
      code: 'REVALIDATION_FAILED',
      details: expect.arrayContaining([expect.stringContaining(`than the limit you approved (${approvedLimit})`)]),
    });
    // Only the gas check failed: the price still holds, so the price check alone would have let it through.
    expect((err as { details: string[] }).details).toHaveLength(1);
    expect(controller.getReview(out.review.proposalId).state).toBe('invalidated');
    expect(await tdaiBalance(USER)).toBe(before);
  });

  /* ------------------------------------------------------------- swaps that pay with a token */

  const WETH_ENTRY: TokenListEntry = { symbol: 'WETH', name: 'Wrapped Ether', address: ANVIL_UNISWAP.weth, decimals: 18, maxTransfer: '10' };
  const SELL = { tokenIn: 'TDAI', tokenOut: 'ETH', amountIn: '100' };

  async function send(from: string, to: string, data: string): Promise<void> {
    const hash = (await rpc.request({ method: 'eth_sendTransaction', params: [{ from, to, data }] })) as string;
    expect((await minedReceipt(hash)).status).toBe('0x1');
  }

  async function readUint(to: string, data: string): Promise<bigint> {
    return BigInt((await rpc.request({ method: 'eth_call', params: [{ to, data }, 'latest'] })) as string);
  }

  const giveTdai = (whole: bigint) => send(ANVIL_UNISWAP.deployer, TDAI, encodeTransfer(USER, whole * 10n ** 18n));
  const routerAllowance = () => readUint(TDAI, encodeAllowance(USER, ANVIL_UNISWAP.router as Address));
  const ethBalance = async (who: string) => BigInt((await rpc.request({ method: 'eth_getBalance', params: [who, 'latest'] })) as string);

  /** The user approves the card in the app, then the wallet sends it; returns the final review. */
  async function approveAndRun(controller: AccessController, review: { proposalId: string; digest: string }) {
    await controller.approve(review.proposalId, review.digest);
    await controller.execute(review.proposalId);
    return controller.trackReceipt(review.proposalId, { pollIntervalMs: 50, timeoutMs: 10_000 });
  }

  it('sells 100 TDAI for ETH: first an exact approval for the router, then the swap, paid out in ETH', async () => {
    await giveTdai(1000n);
    const controller = makeController();

    // 1. The router may not take TDAI yet, so the proposal is an approval for exactly 100 TDAI.
    const first = await controller.proposeSwap(SELL);
    expect(first.status).toBe('awaiting_user_approval');
    if (first.status !== 'awaiting_user_approval') return;
    expect(first.message).toContain('propose_swap again');
    expect(first.review).toMatchObject({
      kind: 'erc20_approve',
      recipient: ANVIL_UNISWAP.router,
      recipientSource: 'app_contract',
      amountEth: '0.0',
      canProceed: true,
      approval: { spender: ANVIL_UNISWAP.router, amount: '100.0', amountRaw: (100n * 10n ** 18n).toString(), token: { symbol: 'TDAI', trusted: true }, forSwapTokenOut: 'ETH' },
    });
    expect(await routerAllowance()).toBe(0n); // nothing happens before the user approves
    expect((await approveAndRun(controller, first.review)).state).toBe('confirmed');
    expect(await routerAllowance()).toBe(100n * 10n ** 18n);

    // 2. Proposed again, it is now the swap itself.
    const second = await controller.proposeSwap(SELL);
    expect(second.status).toBe('awaiting_user_approval');
    if (second.status !== 'awaiting_user_approval') return;
    const swap = exactIn(second.review.swap);
    expect(second.review).toMatchObject({ kind: 'uniswap_swap', recipient: USER, amountWei: '0', canProceed: true });
    expect(swap).toMatchObject({ tokenIn: { symbol: 'TDAI', native: false }, tokenOut: { native: true, symbol: 'ETH' }, amountIn: '100.0', recipient: USER });
    // 100 TDAI at 3000 TDAI/ETH is about 0.0333 ETH before the fee and price impact.
    expect(swap.quotedAmountOut).toMatch(/^0\.033/);
    expect(second.review.checks.find((c) => c.id === 'swap_allowance')?.status).toBe('pass');

    const before = await ethBalance(USER);
    const final = await approveAndRun(controller, second.review);
    expect(final.state).toBe('confirmed');
    expect(final.swap?.outputEvent).toBe('verified');
    expect(BigInt(final.swap!.receivedRaw!) >= BigInt(swap.minAmountOutRaw)).toBe(true);
    // The user got the ETH (less the gas they paid), the tokens left, and no allowance is left over.
    expect(await ethBalance(USER)).toBeGreaterThan(before);
    expect(await readUint(TDAI, encodeBalanceOf(USER))).toBe(900n * 10n ** 18n);
    expect(await routerAllowance()).toBe(0n);
  });

  it('swaps TDAI for WETH (token to token) the same way, paid to the user', async () => {
    await giveTdai(1000n);
    const controller = makeController({ tokens: [ANVIL_SWAP_TOKEN_ENTRY, WETH_ENTRY] });
    const args = { tokenIn: 'TDAI', tokenOut: 'WETH', amountIn: '30' };
    const first = await controller.proposeSwap(args);
    if (first.status !== 'awaiting_user_approval' || first.review.kind !== 'erc20_approve') throw new Error(JSON.stringify(first));
    await approveAndRun(controller, first.review);

    const second = await controller.proposeSwap(args);
    if (second.status !== 'awaiting_user_approval') throw new Error(JSON.stringify(second));
    expect(second.review.swap).toMatchObject({ tokenIn: { symbol: 'TDAI' }, tokenOut: { symbol: 'WETH', native: false } });
    const final = await approveAndRun(controller, second.review);
    expect(final.state).toBe('confirmed');
    expect(final.swap?.outputEvent).toBe('verified');
    expect((await readUint(ANVIL_UNISWAP.weth, encodeBalanceOf(USER))).toString()).toBe(final.swap?.receivedRaw);
  });

  it('a revoked allowance stops the approved swap before the wallet is asked', async () => {
    await giveTdai(1000n);
    // The user approved the router earlier (outside the app); the swap is proposed directly.
    await send(USER, TDAI, encodeApprove(ANVIL_UNISWAP.router as Address, 100n * 10n ** 18n));
    const controller = makeController();
    const out = await controller.proposeSwap(SELL);
    if (out.status !== 'awaiting_user_approval' || out.review.kind !== 'uniswap_swap') throw new Error(JSON.stringify(out));
    await controller.approve(out.review.proposalId, out.review.digest);

    await send(USER, TDAI, encodeApprove(ANVIL_UNISWAP.router as Address, 0n));
    await expect(controller.execute(out.review.proposalId)).rejects.toMatchObject({
      code: 'REVALIDATION_FAILED',
      details: expect.arrayContaining([expect.stringMatching(/Uniswap may only spend .* Approve Uniswap for this amount first/)]),
    });
    expect(await readUint(TDAI, encodeBalanceOf(USER))).toBe(1000n * 10n ** 18n);
  });

  it('an unlimited allowance left from before still swaps, with a warning about the rest', async () => {
    await giveTdai(1000n);
    await send(USER, TDAI, encodeApprove(ANVIL_UNISWAP.router as Address, 2n ** 256n - 1n));
    const out = await makeController().proposeSwap(SELL);
    if (out.status !== 'awaiting_user_approval' || out.review.kind !== 'uniswap_swap') throw new Error(JSON.stringify(out));
    expect(out.review.checks.find((c) => c.id === 'swap_allowance')).toMatchObject({ status: 'warn', message: expect.stringContaining('unlimited') });
    expect(out.review.warnings.join(' ')).toContain('revoke');
  });

  it("asks for no approval when the amount is over the token's cap or more than the user holds", async () => {
    await giveTdai(2000n);
    const controller = makeController();
    const overCap = await controller.proposeSwap({ ...SELL, amountIn: '1001' }); // TDAI's cap is 1000
    expect(overCap).toMatchObject({ status: 'rejected_by_checks', review: { kind: 'uniswap_swap' } });
    if (overCap.status === 'rejected_by_checks') expect(overCap.review.checks.find((c) => c.id === 'policy_token_limit')?.status).toBe('fail');

    const poorer = makeController();
    await send(USER, TDAI, encodeTransfer(ATTACKER, 1950n * 10n ** 18n)); // keep 50
    const short = await poorer.proposeSwap(SELL);
    expect(short).toMatchObject({ status: 'rejected_by_checks', review: { kind: 'uniswap_swap' } });
    if (short.status === 'rejected_by_checks') expect(short.review.checks.find((c) => c.id === 'token_balance')?.status).toBe('fail');
    expect([...controller.listReviews(), ...poorer.listReviews()].some((r) => r.kind === 'erc20_approve')).toBe(false);
  });

  it('a stored approval redirected to another spender cannot be approved, even with a matching digest', async () => {
    await giveTdai(1000n);
    const store = new MemoryProposalStore();
    const controller = makeController({ store });
    const out = await controller.proposeSwap(SELL);
    if (out.status !== 'awaiting_user_approval' || out.review.kind !== 'erc20_approve') throw new Error(JSON.stringify(out));
    const id = out.review.proposalId;
    const record = store.get(id)!;
    const transaction = { ...record.transaction, data: encodeApprove(ATTACKER, 100n * 10n ** 18n) };
    store.set({ ...record, transaction, digest: approvalDigest(transaction) });

    const shown = controller.getReview(id);
    expect(shown.canProceed).toBe(false);
    await expect(controller.approve(id, shown.digest)).rejects.toMatchObject({ code: 'APPROVAL_MISMATCH' });
    expect(await readUint(TDAI, encodeAllowance(USER, ATTACKER))).toBe(0n);
  });
  /* ------------------------------------------------------------- exact output ("buy exactly N") */

  function exactOut(swap: SwapReviewInfo | undefined): Extract<SwapReviewInfo, { mode: 'exact_output' }> {
    if (swap?.mode !== 'exact_output') throw new Error(`expected an exact-output swap, got ${JSON.stringify(swap)}`);
    return swap;
  }

  /** ETH the user paid for gas in a mined transaction. */
  async function gasPaid(hash: string): Promise<bigint> {
    const r = (await rpc.request({ method: 'eth_getTransactionReceipt', params: [hash] })) as { gasUsed: string; effectiveGasPrice: string };
    return BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice);
  }

  const BUY = { tokenIn: 'ETH', tokenOut: 'TDAI', amountOut: '300' };

  it('buys exactly 300 TDAI with ETH: pays at most the maximum and gets unspent ETH back in the same transaction', async () => {
    const controller = makeController();
    const out = await controller.proposeSwap(BUY);
    if (out.status !== 'awaiting_user_approval') throw new Error(JSON.stringify(out));
    const swap = exactOut(out.review.swap);
    expect(swap).toMatchObject({ amountOut: '300.0', tokenIn: { native: true }, tokenOut: { symbol: 'TDAI' }, recipient: USER });
    // 300 TDAI at 3000 TDAI/ETH is a bit over 0.1 ETH after the fee and price impact.
    expect(swap.quotedAmountIn).toMatch(/^0\.100/);
    expect(BigInt(swap.maxAmountInRaw)).toBe((BigInt(swap.quotedAmountInRaw) * 10_050n + 9_999n) / 10_000n);
    expect(out.review.amountWei).toBe(swap.maxAmountInRaw); // the transaction carries the maximum

    const before = await ethBalance(USER);
    const final = await approveAndRun(controller, out.review);
    expect(final.state).toBe('confirmed');
    expect(final.swap?.outputEvent).toBe('verified');
    expect(await tdaiBalance(USER)).toBe(300n * 10n ** 18n); // exactly, not "at least"
    const spent = before - (await ethBalance(USER)) - (await gasPaid(final.txHash!));
    expect(spent <= BigInt(swap.maxAmountInRaw)).toBe(true);
    expect(spent).toBe(BigInt(swap.quotedAmountInRaw)); // nothing moved the pool, so it cost exactly the quote
    expect(await ethBalance(ANVIL_UNISWAP.router)).toBe(0n); // the unused margin went back to the user
  });

  it('sells TDAI for exactly 0.02 ETH through the approval card; at most the slippage margin stays approved', async () => {
    await giveTdai(1000n);
    const controller = makeController();
    const args = { tokenIn: 'TDAI', tokenOut: 'ETH', amountOut: '0.02' };
    const first = await controller.proposeSwap(args);
    if (first.status !== 'awaiting_user_approval' || first.review.kind !== 'erc20_approve') throw new Error(JSON.stringify(first));
    expect(first.review.approval).toMatchObject({ mayLeaveAllowance: true, forSwapTokenOut: 'ETH' });
    const approved = BigInt(first.review.approval!.amountRaw);
    await approveAndRun(controller, first.review);

    const second = await controller.proposeSwap(args);
    if (second.status !== 'awaiting_user_approval') throw new Error(JSON.stringify(second));
    const swap = exactOut(second.review.swap);
    expect(swap.maxAmountInRaw).toBe(approved.toString());
    const final = await approveAndRun(controller, second.review);
    expect(final.state).toBe('confirmed');
    expect(final.swap).toMatchObject({ outputEvent: 'verified', receivedRaw: (2n * 10n ** 16n).toString() });
    const spent = 1000n * 10n ** 18n - (await readUint(TDAI, encodeBalanceOf(USER)));
    expect(spent).toBe(BigInt(swap.quotedAmountInRaw));
    const leftover = await routerAllowance();
    expect(leftover).toBe(approved - spent);
    expect(leftover <= (approved * 50n) / 10_000n + 1n).toBe(true); // within the 0.5% margin
  });

  it('exact output: a price that rose above the approved maximum stops the swap before the wallet is asked', async () => {
    const controller = makeController();
    const out = await controller.proposeSwap(BUY);
    if (out.status !== 'awaiting_user_approval') throw new Error(JSON.stringify(out));
    await controller.approve(out.review.proposalId, out.review.digest);
    await attackerBuys('5'); // TDAI is now dearer: 300 TDAI needs more ETH than approved
    await expect(controller.execute(out.review.proposalId)).rejects.toMatchObject({
      code: 'REVALIDATION_FAILED',
      details: expect.arrayContaining([expect.stringContaining('above the approved maximum')]),
    });
    expect(await tdaiBalance(USER)).toBe(0n);
  });

  it('exact output: a looser maximum written consistently into storage is caught at execution', async () => {
    const store = new MemoryProposalStore();
    const controller = makeController({ store });
    const out = await controller.proposeSwap(BUY);
    if (out.status !== 'awaiting_user_approval') throw new Error(JSON.stringify(out));
    const record = store.get(out.review.proposalId)!;
    if (record.intent.kind !== 'uniswap_swap' || record.intent.mode !== 'exact_output') throw new Error('expected an exact-output swap');
    const intent = { ...record.intent, maxAmountInRaw: (BigInt(record.intent.maxAmountInRaw) * 2n).toString() };
    const transaction = { ...buildSwap(intent, USER, UNISWAP.anvil!), ...(record.transaction.gasLimit !== undefined ? { gasLimit: record.transaction.gasLimit } : {}) };
    store.set({ ...record, intent, transaction, digest: approvalDigest(transaction) });
    const shown = controller.getReview(out.review.proposalId);
    await controller.approve(shown.proposalId, shown.digest);
    await expect(controller.execute(shown.proposalId)).rejects.toMatchObject({
      code: 'REVALIDATION_FAILED',
      details: expect.arrayContaining([expect.stringContaining('most you would pay does not match')]),
    });
    expect(await tdaiBalance(USER)).toBe(0n);
  });
});
