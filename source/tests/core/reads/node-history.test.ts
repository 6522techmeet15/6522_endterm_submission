import { getAddress } from 'ethers';
import { describe, expect, it } from 'vitest';
import { Eip1193Wallet } from '../../../packages/adapters/wallets/browser/eip1193-wallet.js';
import { MockEip1193Provider } from '../../helpers/mock-eip1193.js';
import { AgentToolRegistry } from '../../../packages/core/tools/registry.js';
import { NETWORKS, type NetworkConfig } from '../../../packages/shared/config/networks.js';
import { AccessController } from '../../../packages/core/controller/access-controller.js';
import { AddressBook } from '../../../packages/core/permissions/address-book.js';
import { TokenRegistry } from '../../../packages/core/permissions/token-registry.js';
import { addressTopic, ERC20_TRANSFER_TOPIC } from '../../../packages/core/tokens/erc20.js';
import { AccessLayerError } from '../../../packages/shared/errors/errors.js';
import type { ExplorerSource } from '../../../packages/core/tools/explorer-client.js';
import { createPassthroughIntentLayer } from '../../helpers/passthrough-intent-layer.js';

// #280: get_onchain_history reads the wallet's own node when Etherscan cannot serve the network.
const ME = getAddress('0x0000000000000000000000000000000000000a11');
const RAHUL = getAddress('0x70997970c51812dc3a010c7d01b50e0d17dc79c8');
const STRANGER = getAddress('0x00000000000000000000000000000000000000bb');
const TUSD = getAddress('0x700b6a60ce7eaaea56f065753d8dcb9653dbad35');
const NOV_29 = BigInt(Date.parse('2026-11-29T10:00:00Z') / 1000);
const NOV_02 = BigInt(Date.parse('2026-11-02T10:00:00Z') / 1000);
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

const notSetUp = (code: string): ExplorerSource => ({
  history: async () => {
    throw new AccessLayerError('EXPLORER_UNAVAILABLE', `explorer says ${code}`, [code]);
  },
  profile: async () => ({}),
});

function setup(network: NetworkConfig = NETWORKS.anvil, explorer?: ExplorerSource) {
  const provider = new MockEip1193Provider({ account: ME, chainId: network.chainId });
  provider.blockNumber = 5n;
  const transfer = (from: string, to: string, raw: bigint, block: bigint, n: number) =>
    provider.logs.push({ address: TUSD, topics: [ERC20_TRANSFER_TOPIC, addressTopic(from as `0x${string}`), addressTopic(to as `0x${string}`)], data: `0x${raw.toString(16).padStart(64, "0")}`, blockNumber: block, transactionHash: hash(n) });
  transfer(RAHUL, ME, 20_000_000n, 2n, 1); // 20 TUSD from Rahul, 2 Nov
  transfer(STRANGER, ME, 5_000_000n, 4n, 2); // 5 TUSD from a stranger, 29 Nov
  transfer(ME, RAHUL, 1_000_000n, 4n, 3); // 1 TUSD to Rahul, 29 Nov
  for (let n = 0n; n <= 5n; n++) provider.blocks.set(n, { timestamp: n < 3n ? NOV_02 : NOV_29 });
  provider.blocks.set(3n, {
    timestamp: NOV_29,
    transactions: [
      { hash: hash(10), from: RAHUL, to: ME, value: 5n * 10n ** 16n }, // 0.05 ETH from Rahul
      { hash: hash(11), from: RAHUL, to: ME, value: 10n ** 18n }, // reverted: moved nothing
      { hash: hash(12), from: STRANGER, to: RAHUL, value: 10n ** 18n }, // not the user's
    ],
  });
  provider.revertedHashes.add(hash(11));
  const addressBook = new AddressBook([{ name: 'Rahul', address: RAHUL }]);
  const tokens = new TokenRegistry([{ symbol: 'TUSD', name: 'Test USD', address: TUSD, decimals: 6, maxTransfer: '1000' }]);
  const controller = new AccessController({
    intentLayer: createPassthroughIntentLayer(),
    wallet: new Eip1193Wallet(provider),
    network,
    policy: { allowedChainIds: [network.chainId], maxNativeTransferWei: 10n ** 18n, requireApproval: true },
    addressBook,
    tokens,
  });
  const registry = new AgentToolRegistry(controller.agentPort(), addressBook, undefined, undefined, undefined, undefined, undefined, explorer);
  const call = async (args: unknown = {}) => registry.dispatch('get_onchain_history', JSON.stringify(args));
  return { provider, call };
}

describe('get_onchain_history from the wallet node (#280)', () => {
  it('on the local chain: received tokens and ETH, a reverted payment left out, with totals and contact names', async () => {
    const { call } = setup(NETWORKS.anvil, notSetUp('LOCAL_NETWORK'));
    const r = await call({ direction: 'in' });
    expect(r).toMatchObject({
      ok: true,
      result: {
        historyOf: "the user's connected account",
        source: 'wallet node',
        explorer: expect.stringContaining('local test network'),
        complete: true,
        matched: 3,
        transfers: [
          { date: '2026-11-29', kind: 'token', direction: 'in', counterparty: STRANGER, asset: 'TUSD', amount: '5.0', txHash: hash(2) },
          { date: '2026-11-29', kind: 'eth', direction: 'in', counterparty: RAHUL, contact: 'Rahul', asset: 'ETH', amount: '0.05', txHash: hash(10) },
          { date: '2026-11-02', kind: 'token', direction: 'in', counterparty: RAHUL, contact: 'Rahul', asset: 'TUSD', amount: '20.0' },
        ],
      },
    });
    const result = (r as { result: { totals: unknown[]; note: string } }).result;
    expect(result.totals).toEqual(
      expect.arrayContaining([
        { asset: 'TUSD', token: TUSD, receivedAmount: '25.0', sentAmount: '0.0', transfers: 2 },
        { asset: 'ETH', receivedAmount: '0.05', sentAmount: '0.0', transfers: 1 },
      ]),
    );
    expect(result.note).toContain("wallet's own node");
  });

  it('with no explorer at all: "did Rahul pay me today" filters by counterparty and UTC day', async () => {
    const { call } = setup(NETWORKS.anvil);
    const r = await call({ direction: 'in', counterparty: 'Rahul', fromDate: '2026-11-29', toDate: '2026-11-29' });
    expect(r).toMatchObject({ ok: true, result: { matched: 1, transfers: [{ kind: 'eth', counterparty: RAHUL, amount: '0.05' }] } });
  });

  it('sent and received together: a payment out is "out"', async () => {
    const { call } = setup(NETWORKS.anvil);
    const r = (await call({ asset: 'TUSD' })) as { result: { transfers: { direction: string }[]; totals: unknown[] } };
    expect(r.result.transfers.map((t) => t.direction).sort()).toEqual(['in', 'in', 'out']);
    expect(r.result.totals).toEqual([{ asset: 'TUSD', token: TUSD, receivedAmount: '25.0', sentAmount: '1.0', transfers: 3 }]);
  });

  it('a token transfer of 0 is left out, in either direction: anyone can log one with a lookalike address (#404)', async () => {
    const { provider, call } = setup(NETWORKS.anvil);
    const LOOKALIKE = getAddress('0x70997970c51812dc3a010c7d01b50e0d17dc79c9'); // Rahul's address but the last character
    const zero = (from: string, to: string, n: number) =>
      provider.logs.push({ address: TUSD, topics: [ERC20_TRANSFER_TOPIC, addressTopic(from as `0x${string}`), addressTopic(to as `0x${string}`)], data: `0x${'0'.repeat(64)}`, blockNumber: 4n, transactionHash: hash(n) });
    zero(ME, LOOKALIKE, 4); // "sent" by the user: a transferFrom of 0 needs no allowance
    zero(LOOKALIKE, ME, 5); // "received" from the lookalike
    for (const direction of ['any', 'in', 'out'] as const) {
      const r = (await call({ asset: 'TUSD', direction })) as { result: { transfers: { counterparty: string }[]; matched: number } };
      expect(r.result.transfers.map((t) => t.counterparty), direction).not.toContain(LOOKALIKE);
      expect(r.result.matched, direction).toBe({ any: 3, in: 2, out: 1 }[direction]);
    }
    const byLookalike = (await call({ asset: 'TUSD', counterparty: LOOKALIKE.toLowerCase() })) as { result: { transfers: unknown[] } };
    expect(byLookalike.result.transfers).toEqual([]);
  });

  it('on a public network without a key: ETH from the blocks where the balance changed, without reading every block', async () => {
    const { call, provider } = setup(NETWORKS.sepolia, notSetUp('NOT_SET_UP'));
    const E = (n: number) => BigInt(Math.round(n * 1e6)) * 10n ** 12n;
    const CONTRACT = getAddress('0x00000000000000000000000000000000000000cc');
    provider.blockNumber = 1000n;
    provider.balanceHistory.set(ME.toLowerCase(), [[0n, E(1)], [300n, E(0.89)], [600n, E(1.09)], [900n, E(1.14)]]);
    provider.blocks.set(300n, { timestamp: NOV_29, transactions: [{ hash: hash(20), from: ME, to: STRANGER, value: E(0.1) }] }); // sent, plus gas
    provider.blocks.set(600n, { timestamp: NOV_29, transactions: [{ hash: hash(21), from: STRANGER, to: CONTRACT, value: 0n }] }); // a contract paid 0.2
    provider.blocks.set(900n, { timestamp: NOV_29, transactions: [{ hash: hash(22), from: RAHUL, to: ME, value: E(0.05) }] });
    const r = (await call({ direction: 'in', asset: 'ETH' })) as { ok: boolean; result: { transfers: Record<string, unknown>[]; totals: unknown[]; note: string; explorer: string } };
    expect(r.ok).toBe(true);
    expect(r.result.explorer).toContain('ETHERSCAN_API_KEY');
    expect(r.result.transfers).toEqual([
      expect.objectContaining({ kind: 'eth', direction: 'in', counterparty: RAHUL, contact: 'Rahul', amount: '0.05', txHash: hash(22) }),
      expect.objectContaining({ kind: 'eth', direction: 'in', from: expect.stringContaining('contract'), amount: '0.2' }),
    ]);
    expect(r.result.totals).toEqual([{ asset: 'SepoliaETH', receivedAmount: '0.25', sentAmount: '0.0', transfers: 2 }]);
    expect(r.result.note).toContain('balance changed');
    expect(provider.calls.filter((c) => c === 'eth_getBlockByNumber').length).toBeLessThan(10); // 3 blocks, not 1000
    expect(provider.calls.filter((c) => c === 'eth_getBalance').length).toBeLessThan(40);
  });

  it('a node without past balances: tokens still come back, and the note says why ETH is missing', async () => {
    const { call, provider } = setup(NETWORKS.sepolia, notSetUp('NOT_SET_UP'));
    provider.balanceHistory.set(ME.toLowerCase(), [[0n, 10n ** 18n]]);
    provider.prunedBefore = 3n;
    const r = (await call({ direction: 'in' })) as { ok: boolean; result: { transfers: { kind: string }[]; errors: { asset: string }[]; note: string } };
    expect(r.ok).toBe(true);
    expect(r.result.transfers.map((t) => t.kind)).toEqual(['token', 'token']);
    expect(r.result.errors).toEqual([expect.objectContaining({ asset: 'SepoliaETH' })]); // the network's own name, as the Etherscan path gives it
    expect(r.result.note).toContain('did not give past balances');
  });

  it('a passing Etherscan failure is told as it is, not replaced by a shorter node read', async () => {
    const { call } = setup(NETWORKS.anvil, notSetUp('RATE_LIMITED'));
    expect(await call({ direction: 'in' })).toMatchObject({ ok: false, error: { code: 'EXPLORER_UNAVAILABLE', message: 'explorer says RATE_LIMITED' } });
  });

  it('fees and unlisted tokens need Etherscan', async () => {
    const { call } = setup(NETWORKS.anvil);
    expect(await call({ order: 'highestFee' })).toMatchObject({ ok: false, error: { code: 'EXPLORER_UNAVAILABLE' } });
    expect(await call({ asset: getAddress('0x00000000000000000000000000000000000000e7') })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENTS' } });
  });
});
