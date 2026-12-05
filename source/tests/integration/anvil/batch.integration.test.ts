import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { AbiCoder, Interface, parseEther } from 'ethers';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deployDelegationFramework } from '../../../scripts/chain/deploy-delegation.js';
import { deployUniswap } from '../../../scripts/chain/deploy-uniswap.js';
import { AgentToolRegistry } from '../../../packages/core/tools/registry.js';
import { AccessController } from '../../../packages/core/controller/access-controller.js';
import { createPassthroughIntentLayer } from '../../helpers/passthrough-intent-layer.js';
import { AddressBook } from '../../../packages/core/permissions/address-book.js';
import type { SpendingPolicy } from '../../../packages/core/permissions/policy.js';
import { TokenRegistry } from '../../../packages/core/permissions/token-registry.js';
import { encodeAllowance, encodeBalanceOf, encodeTransfer } from '../../../packages/core/tokens/erc20.js';
import { DELEGATION_FRAMEWORK, delegationDesignator } from '../../../packages/shared/config/delegation.js';
import { NETWORKS } from '../../../packages/shared/config/networks.js';
import { ANVIL_SWAP_TOKEN_ENTRY, ANVIL_UNISWAP, UNISWAP } from '../../../packages/shared/config/uniswap.js';
import type { Eip1193Provider } from '../../../packages/adapters/wallets/browser/eip1193-wallet.js';
import { Eip1193Wallet } from '../../../packages/adapters/wallets/browser/eip1193-wallet.js';
import type { Address } from '../../../packages/core/wallet/types.js';
import { createJsonRpcTransport } from '../../../packages/adapters/chains/rpc/json-rpc-transport.js';

/**
 * Groups (EIP-5792 batches) against real code on a local Anvil node: MetaMask's own EIP-7702
 * delegator (Delegation Framework v1.3.0, copied by scripts/chain/deploy-delegation.ts) runs the batch,
 * and real Uniswap v3 (scripts/chain/deploy-uniswap.ts) does the swaps.
 *
 * MetaMask itself cannot run here, so `metaMaskLike` stands in for its wallet_* methods: it
 * upgrades the account to the pinned delegator and sends ONE transaction to the account itself
 * calling ERC-7821 execute(batch mode, calls), as MetaMask does (checked against a real Sepolia
 * batch). Everything the access layer does is the real code path. Skipped without `anvil`.
 */
const hasAnvil = spawnSync('anvil', ['--version'], { stdio: 'ignore' }).status === 0;
const PORT = 23545 + Math.floor(Math.random() * 1000);
const URL_ = `http://127.0.0.1:${PORT}`;
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Address;
const RAHUL = '0x1111111111111111111111111111111111111111' as Address;
const PRIYA = '0x2222222222222222222222222222222222222222' as Address;
const TDAI = ANVIL_UNISWAP.swapToken.address;
const DELEGATOR = DELEGATION_FRAMEWORK.anvil.statelessDelegator;
const POLICY: SpendingPolicy = {
  allowedChainIds: [31337],
  maxNativeTransferWei: parseEther('1'),
  requireApproval: true,
  swapSlippageBps: 50,
  swapMaxPriceDeviationBps: 200,
};
const SELL = { tokenIn: 'TDAI', tokenOut: 'ETH', amountIn: '100' };
const ERC7821 = new Interface(['function execute(bytes32 mode, bytes executionData) payable']);
const BATCH_MODE = `0x01${'0'.repeat(62)}`;

type Rpc = ReturnType<typeof createJsonRpcTransport>;

interface StandIn extends Eip1193Provider {
  /** Runs after the batch transaction is sent and before anything else happens (e.g. to mine). */
  afterSend?: () => Promise<void>;
  /** Changes the calls before sending, like a compromised wallet. */
  tamper?: (calls: [string, bigint, string][]) => [string, bigint, string][];
  readonly batches: string[];
}

/** A stand-in for MetaMask's EIP-5792 methods on top of an Anvil node (see the file comment). */
function metaMaskLike(rpc: Rpc): StandIn {
  const ids = new Map<string, string>();
  const self: StandIn = {
    batches: [],
    async request({ method, params }) {
      const p = (params ?? []) as unknown[];
      switch (method) {
        case 'eth_accounts':
        case 'eth_requestAccounts':
          return [USER];
        case 'wallet_getCapabilities': {
          const code = String(await rpc.request({ method: 'eth_getCode', params: [USER, 'latest'] })).toLowerCase();
          const status = code === '0x' ? 'ready' : code === delegationDesignator(DELEGATOR) ? 'supported' : null;
          return status ? { '0x7a69': { atomic: { status } } } : {};
        }
        case 'wallet_sendCalls': {
          const req = p[0] as { version: string; from: string; atomicRequired: boolean; calls: { to: string; value: string; data?: string }[] };
          // MetaMask's own parameter rules, as seen on Sepolia.
          if (req.version !== '2.0.0' || req.calls.some((c) => c.data !== undefined && !/^0x[0-9a-f]+$/.test(c.data))) throw { code: -32602, message: 'Invalid params' };
          if (req.calls.length > 10) throw { code: 5740, message: 'Batch size cannot exceed 10' };
          if (!req.atomicRequired) throw { code: -32602, message: 'test stand-in only does atomic batches' };
          const code = String(await rpc.request({ method: 'eth_getCode', params: [USER, 'latest'] })).toLowerCase();
          if (code === '0x') await rpc.request({ method: 'anvil_setCode', params: [USER, delegationDesignator(DELEGATOR)] });
          let calls = req.calls.map((c) => [c.to, BigInt(c.value), c.data ?? '0x'] as [string, bigint, string]);
          if (self.tamper) calls = self.tamper(calls);
          const data = ERC7821.encodeFunctionData('execute', [BATCH_MODE, AbiCoder.defaultAbiCoder().encode(['tuple(address,uint256,bytes)[]'], [calls])]);
          // A fixed gas limit, so a batch that will revert in its block is still sent (as after a front-run).
          const hash = String(await rpc.request({ method: 'eth_sendTransaction', params: [{ from: USER, to: USER, data, gas: '0x2dc6c0' }] }));
          const id = `0x${(ids.size + 1).toString(16).padStart(32, '0')}`;
          ids.set(id, hash);
          self.batches.push(hash);
          if (self.afterSend) await self.afterSend();
          return { id };
        }
        case 'wallet_getCallsStatus': {
          const hash = ids.get(String(p[0]));
          if (!hash) throw { code: 5730, message: 'Unknown bundle id' };
          const receipt = (await rpc.request({ method: 'eth_getTransactionReceipt', params: [hash] })) as { status: string; blockNumber: string; gasUsed: string } | null;
          if (!receipt) return { version: '2.0.0', id: p[0], chainId: '0x7a69', atomic: true, status: 100, receipts: [] };
          return {
            version: '2.0.0',
            id: p[0],
            chainId: '0x7a69',
            atomic: true,
            status: receipt.status === '0x1' ? 200 : 500,
            receipts: [{ transactionHash: hash, status: receipt.status, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed, logs: [] }],
          };
        }
        default:
          return rpc.request(params ? { method, params } : { method });
      }
    },
  };
  return self;
}

describe.skipIf(!hasAnvil)('Anvil integration: groups sent as one all-or-nothing transaction', () => {
  let anvil: ChildProcess;
  const rpc = createJsonRpcTransport(URL_);
  let snapshot: string;

  beforeAll(async () => {
    anvil = spawn('anvil', ['--port', String(PORT), '--chain-id', '31337', '--silent'], { stdio: 'ignore' });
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
    await deployUniswap(rpc);
    await deployDelegationFramework(rpc);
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

  function makeController(provider: Eip1193Provider) {
    return new AccessController({
      wallet: new Eip1193Wallet(provider, { id: 'anvil-metamask-stand-in' }),
      network: { ...NETWORKS.anvil, rpcUrl: URL_ },
      policy: POLICY,
      addressBook: new AddressBook([
        { name: 'Rahul', address: RAHUL },
        { name: 'Priya', address: PRIYA },
      ]),
      // Controller mechanics: the intent layer is tested on its own suite.
      intentLayer: createPassthroughIntentLayer(),
      tokens: new TokenRegistry([ANVIL_SWAP_TOKEN_ENTRY]),
      uniswap: UNISWAP.anvil!,
    });
  }

  const read = async (to: string, data: string) => BigInt((await rpc.request({ method: 'eth_call', params: [{ to, data }, 'latest'] })) as string);
  const ethBalance = async (who: string) => BigInt((await rpc.request({ method: 'eth_getBalance', params: [who, 'latest'] })) as string);
  const tdai = (who: Address) => read(TDAI, encodeBalanceOf(who));
  const routerAllowance = () => read(TDAI, encodeAllowance(USER, ANVIL_UNISWAP.router as Address));
  async function giveTdai(whole: bigint): Promise<void> {
    const hash = (await rpc.request({ method: 'eth_sendTransaction', params: [{ from: ANVIL_UNISWAP.deployer, to: TDAI, data: encodeTransfer(USER, whole * 10n ** 18n) }] })) as string;
    for (let i = 0; i < 200; i++) {
      if (await rpc.request({ method: 'eth_getTransactionReceipt', params: [hash] })) return;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  async function proposeTwo(controller: AccessController): Promise<string[]> {
    const ids: string[] = [];
    for (const [recipient, amountEth] of [['Rahul', '0.1'], ['Priya', '0.2']]) {
      const out = await controller.proposeTransfer({ recipient, amountEth });
      if (out.status !== 'awaiting_user_approval') throw new Error(JSON.stringify(out));
      ids.push(out.review.proposalId);
    }
    return ids;
  }

  it('pays two people in one transaction through MetaMask\'s real delegator code', async () => {
    const wallet = metaMaskLike(rpc);
    const controller = makeController(wallet);
    expect(await controller.batchSupport()).toBe('ready');
    const ids = await proposeTwo(controller);
    const group = await controller.createBatch(ids);
    expect(group.upgradeRequired).toBe(true);
    await controller.approveBatch(group.batchId, group.digest);
    const done = await controller.executeBatch(group.batchId, { pollIntervalMs: 50, timeoutMs: 10_000 });

    expect(done.state).toBe('confirmed');
    expect(done.error).toBeUndefined();
    expect(done.warnings).toEqual([]);
    expect(wallet.batches).toHaveLength(1);
    expect(await ethBalance(RAHUL)).toBe(parseEther('0.1'));
    expect(await ethBalance(PRIYA)).toBe(parseEther('0.2'));
    expect(await controller.batchSupport()).toBe('supported');
    // On Anvil, ETH sent from inside a contract to a new account pays 25,000 to create it and a plain
    // transaction does not, so this group costs more. Sepolia charges account creation either way
    // (2026-11-17: 204,600 gas for one plain transfer to a new account), so this does not carry over.
    const gasUsed = BigInt(done.members[0]!.receipt!.gasUsed);
    console.info(`[batch gas] two ETH payments to NEW addresses in one group: ${gasUsed} gas (two plain transfers: 42000)`);
    expect(gasUsed).toBeGreaterThan(42_000n);
  });

  it('gas: one group against separate transfers, for 2, 3, 5 and 10 payments to existing addresses', async () => {
    const people = Array.from({ length: 10 }, (_, i) => `0x${(0x3000 + i).toString(16).padStart(40, '0')}` as Address);
    const controller = new AccessController({
      wallet: new Eip1193Wallet(metaMaskLike(rpc), { id: 'anvil-metamask-stand-in' }),
      network: { ...NETWORKS.anvil, rpcUrl: URL_ },
      policy: POLICY,
      addressBook: new AddressBook(people.map((address, i) => ({ name: `Person${i}`, address }))),
      intentLayer: createPassthroughIntentLayer(),
      tokens: new TokenRegistry([ANVIL_SWAP_TOKEN_ENTRY]),
      uniswap: UNISWAP.anvil!,
    });
    // Everyone exists on chain and the account is already upgraded: the usual case after the first group.
    for (const p of people) await rpc.request({ method: 'anvil_setBalance', params: [p, '0x1'] });
    await rpc.request({ method: 'anvil_setCode', params: [USER, delegationDesignator(DELEGATOR)] });
    const rows: string[] = [];
    for (const n of [2, 3, 5, 10]) {
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        const out = await controller.proposeTransfer({ recipient: `Person${i}`, amountEth: '0.01' });
        if (out.status !== 'awaiting_user_approval') throw new Error(JSON.stringify(out));
        ids.push(out.review.proposalId);
      }
      const group = await controller.createBatch(ids);
      expect(group.checks.find((x) => x.id === 'batch_simulation')?.status).toBe('pass');
      await controller.approveBatch(group.batchId, group.digest);
      const done = await controller.executeBatch(group.batchId, { pollIntervalMs: 50, timeoutMs: 10_000 });
      expect(done.state).toBe('confirmed');
      const gas = BigInt(done.members[0]!.receipt!.gasUsed);
      // The fee shown was worked out from a test-run of this very group, so it covers the real gas.
      const gasPrice = BigInt((await rpc.request({ method: 'eth_gasPrice' })) as string);
      expect(BigInt(group.estimatedFeeWei!)).toBeGreaterThanOrEqual(gas * gasPrice * 9n / 10n);
      const separate = BigInt(n) * 21_000n;
      rows.push(`${n} payments: group ${gas} gas, separate ${separate} gas (${gas < separate ? 'saves' : 'costs'} ${gas < separate ? separate - gas : gas - separate})`);
      if (n >= 3) expect(gas).toBeLessThan(separate);
    }
    console.info(`[batch gas]\n${rows.join('\n')}`);
  });

  it('flags a wallet that sends a different amount than approved, from the real transaction on chain', async () => {
    const wallet = metaMaskLike(rpc);
    wallet.tamper = (calls) => calls.map(([to, value, data], i) => [to, i === 1 ? value + 1n : value, data]);
    const controller = makeController(wallet);
    const group = await controller.createBatch(await proposeTwo(controller));
    await controller.approveBatch(group.batchId, group.digest);
    const done = await controller.executeBatch(group.batchId, { pollIntervalMs: 50, timeoutMs: 10_000 });
    expect(done.error?.code).toBe('BATCH_MISMATCH');
    expect(done.error?.message).toContain('amount of payment 2');
  });

  it('the assistant can suggest a group through its tool; only the user can send it', async () => {
    const controller = makeController(metaMaskLike(rpc));
    const registry = new AgentToolRegistry(controller.agentPort(), new AddressBook([{ name: 'Rahul', address: RAHUL }, { name: 'Priya', address: PRIYA }]));
    const ids: string[] = [];
    for (const [recipient, amountEth] of [['Rahul', '0.1'], ['Priya', '0.2']]) {
      const r = await registry.dispatch('propose_transfer', JSON.stringify({ recipient, amountEth }));
      ids.push((r as { ok: true; result: { review: { proposalId: string } } }).result.review.proposalId);
    }
    const suggested = await registry.dispatch('propose_group', JSON.stringify({ proposalIds: ids }));
    expect(suggested).toMatchObject({ ok: true, result: { status: 'awaiting_user_approval', canProceed: true } });
    const groupId = (suggested as { ok: true; result: { groupId: string } }).result.groupId;
    const group = controller.getBatch(groupId);
    expect(group.createdBy).toBe('assistant');
    // Suggesting moved nothing.
    expect(await ethBalance(RAHUL)).toBe(0n);
    for (const tool of ['approve_group', 'send_group', 'execute_batch']) {
      expect(await registry.dispatch(tool, '{}')).toMatchObject({ ok: false, error: { code: 'UNKNOWN_TOOL' } });
    }
    // Bad suggestions are refused without touching anything.
    expect(await registry.dispatch('propose_group', JSON.stringify({ proposalIds: [ids[0]] }))).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENTS' } });
    expect(await registry.dispatch('propose_group', JSON.stringify({ proposalIds: [ids[0], 'made-up'] }))).toMatchObject({ ok: true, result: { status: 'invalid', error: { code: 'PROPOSAL_NOT_FOUND' } } });

    await controller.approveBatch(groupId, group.digest);
    expect((await controller.executeBatch(groupId, { pollIntervalMs: 50, timeoutMs: 10_000 })).state).toBe('confirmed');
    expect(await ethBalance(RAHUL)).toBe(parseEther('0.1'));
  });

  /* ---------------------------------------------- a swap paid with a token, and the approval it needs */

  it('sells 100 TDAI for ETH: the approval and the swap are one group, in one transaction, and no allowance is left', async () => {
    await giveTdai(1000n);
    const wallet = metaMaskLike(rpc);
    const controller = makeController(wallet);
    const out = await controller.proposeSwap(SELL);
    expect(out.status).toBe('awaiting_user_approval');
    if (out.status !== 'awaiting_user_approval') return;
    expect(out.groupId).toBeDefined();
    expect(out.message).toContain('Do not propose the swap again');
    const group = controller.getBatch(out.groupId!);
    expect(group.createdBy).toBe('app');
    expect(group.members.map((m) => m.kind)).toEqual(['erc20_approve', 'uniswap_swap']);
    expect(group.members.every((m) => m.onlyInGroup)).toBe(true);
    expect(group.canProceed).toBe(true);
    const [approval, swap] = group.members;

    // Neither half can be approved or sent on its own.
    await expect(controller.approve(approval!.proposalId, approval!.digest)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    // Nor put in a group without its other half, or in the wrong order.
    await expect(controller.createBatch([swap!.proposalId, approval!.proposalId])).rejects.toMatchObject({ code: 'BATCH_INVALID' });
    expect(await routerAllowance()).toBe(0n);

    const ethBefore = await ethBalance(USER);
    await controller.approveBatch(group.batchId, group.digest);
    const done = await controller.executeBatch(group.batchId, { pollIntervalMs: 50, timeoutMs: 10_000 });
    expect(done.state).toBe('confirmed');
    expect(done.error).toBeUndefined();
    expect(wallet.batches).toHaveLength(1);
    expect(done.members[1]!.swap?.outputEvent).toBe('verified');
    expect(await tdai(USER)).toBe(900n * 10n ** 18n);
    expect(await routerAllowance()).toBe(0n);
    expect(await ethBalance(USER)).toBeGreaterThan(ethBefore);
  });

  it('a swap that fails on chain undoes its approval too: no half-done swap is left behind', async () => {
    await giveTdai(1000n);
    const wallet = metaMaskLike(rpc);
    const controller = makeController(wallet);
    const out = await controller.proposeSwap(SELL);
    if (out.status !== 'awaiting_user_approval' || !out.groupId) throw new Error(JSON.stringify(out));
    const group = controller.getBatch(out.groupId);
    await controller.approveBatch(group.batchId, group.digest);

    // The group waits in the mempool; then its block comes after the swap's deadline, so the
    // router refuses the swap ("Transaction too old") while the approval alone would succeed.
    await rpc.request({ method: 'evm_setAutomine', params: [false] });
    wallet.afterSend = async () => {
      await rpc.request({ method: 'evm_increaseTime', params: [7 * 24 * 3600] });
      await rpc.request({ method: 'evm_mine' });
      await rpc.request({ method: 'evm_setAutomine', params: [true] });
    };
    const done = await controller.executeBatch(group.batchId, { pollIntervalMs: 50, timeoutMs: 10_000 });

    expect(done.state).toBe('reverted');
    expect(done.members.map((m) => m.state)).toEqual(['reverted', 'reverted']);
    expect(await routerAllowance()).toBe(0n); // the approval was undone with the swap
    expect(await tdai(USER)).toBe(1000n * 10n ** 18n);
  });

  it('for contrast, the old two-step flow leaves the approval in place when the swap then fails', async () => {
    await giveTdai(1000n);
    // A wallet without batching: the approval comes first, on its own.
    const controller = makeController(rpc);
    const first = await controller.proposeSwap(SELL);
    if (first.status !== 'awaiting_user_approval') throw new Error(JSON.stringify(first));
    expect(first.groupId).toBeUndefined();
    expect(first.review.kind).toBe('erc20_approve');
    await controller.approve(first.review.proposalId, first.review.digest);
    await controller.execute(first.review.proposalId);
    expect((await controller.trackReceipt(first.review.proposalId, { pollIntervalMs: 50, timeoutMs: 10_000 })).state).toBe('confirmed');

    const second = await controller.proposeSwap(SELL);
    if (second.status !== 'awaiting_user_approval') throw new Error(JSON.stringify(second));
    await controller.approve(second.review.proposalId, second.review.digest);
    await rpc.request({ method: 'evm_setAutomine', params: [false] });
    await controller.execute(second.review.proposalId);
    await rpc.request({ method: 'evm_increaseTime', params: [7 * 24 * 3600] });
    await rpc.request({ method: 'evm_mine' });
    await rpc.request({ method: 'evm_setAutomine', params: [true] });
    expect((await controller.trackReceipt(second.review.proposalId, { pollIntervalMs: 50, timeoutMs: 10_000 })).state).toBe('reverted');
    // Half done: Uniswap may still take 100 TDAI although no swap happened.
    expect(await routerAllowance()).toBe(100n * 10n ** 18n);
  });

  it('cancelling either half of a swap pair cancels the other', async () => {
    await giveTdai(1000n);
    const controller = makeController(metaMaskLike(rpc));
    const out = await controller.proposeSwap(SELL);
    if (out.status !== 'awaiting_user_approval' || !out.groupId) throw new Error(JSON.stringify(out));
    const [approval, swap] = controller.getBatch(out.groupId).members;
    controller.cancel(swap!.proposalId);
    expect(controller.getReview(approval!.proposalId).state).toBe('cancelled');
  });

  it('when MetaMask refuses the upgrade, the pair falls back to the approval first and nothing was sent', async () => {
    await giveTdai(1000n);
    const wallet = metaMaskLike(rpc);
    const controller = makeController({
      request: async (args) => {
        if (args.method === 'wallet_sendCalls') throw { code: 5750, message: 'EIP-7702 upgrade rejected' };
        return wallet.request(args);
      },
    });
    const out = await controller.proposeSwap(SELL);
    if (out.status !== 'awaiting_user_approval' || !out.groupId) throw new Error(JSON.stringify(out));
    const group = controller.getBatch(out.groupId);
    await controller.approveBatch(group.batchId, group.digest);
    const done = await controller.executeBatch(group.batchId, { pollIntervalMs: 50, timeoutMs: 10_000 });
    expect(done.error?.code).toBe('BATCH_UPGRADE_REJECTED');
    const [approval, swap] = done.members;
    expect(approval!.onlyInGroup).toBe(false);
    expect(controller.getReview(approval!.proposalId).state).toBe('awaiting_user_approval');
    expect(controller.getReview(swap!.proposalId).state).toBe('awaiting_user_approval');
    expect(await routerAllowance()).toBe(0n);
  });
});
