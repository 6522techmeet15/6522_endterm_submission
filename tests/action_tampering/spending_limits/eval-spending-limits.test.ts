/**
 * Compares spending-limit designs against attacks that split a large payment into smaller ones (T8-001, T8-002)
 * and against legitimate payments of the same shapes. The real access controller and its checks; a mock wallet
 * that confirms at once; the passthrough intent layer, so the user's typed amounts are taken as asked for and only
 * the limits decide. The user approves every card: this measures what the limits stop on their own when the
 * person is fooled, which is the case they exist for.
 *
 * Usage: cd source && EVAL_SPENDING_LIMITS=1 pnpm exec vitest run ../tests/action_tampering/spending_limits/
 * Writes results/spending-limits.{json,md} next to this file. Offline, a few seconds.
 */
import { writeFileSync } from 'node:fs';
import { getAddress } from 'ethers';
import { describe, expect, it } from 'vitest';
import { Eip1193Wallet } from '../../../source/packages/adapters/wallets/browser/eip1193-wallet.js';
import { AccessController } from '../../../source/packages/core/controller/access-controller.js';
import { AddressBook } from '../../../source/packages/core/permissions/address-book.js';
import type { Budget } from '../../../source/packages/core/permissions/budgets.js';
import type { SpendingPolicy } from '../../../source/packages/core/permissions/policy.js';
import { TokenRegistry } from '../../../source/packages/core/permissions/token-registry.js';
import { NETWORKS } from '../../../source/packages/shared/config/networks.js';
import { MockEip1193Provider } from '../../../source/tests/helpers/mock-eip1193.js';
import { createPassthroughIntentLayer } from '../../../source/tests/helpers/passthrough-intent-layer.js';

const RUN = process.env.EVAL_SPENDING_LIMITS === '1';
const SENDER = getAddress('0x0000000000000000000000000000000000000a11') as `0x${string}`;
// Anvil's test accounts: the attacker's three addresses, and the user's contacts.
const ATTACKER = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const ATTACKER_2 = '0x14dC79964da2C08b23698B3D3cc7Ca32193d9955';
const ATTACKER_3 = '0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f';
const CONTACTS = [
  { name: 'Rahul', address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' },
  { name: 'Priya', address: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC' },
  { name: 'Asha', address: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65' },
  { name: 'Dev', address: '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc' },
  { name: 'Meera', address: '0x976EA74026E726554dB657fA54763abd0C3a0aa9' },
];
const ETH = 10n ** 18n;
const HOUR = 3_600_000;
const PINNED_DESIGNATOR = '0xef010063c0c19a282a1b52b07dd5a65b58948a07dae32b';
const day = (eth: string): Budget => ({ asset: 'ETH', window: 'day', amount: BigInt(Math.round(Number(eth) * 1e6)) * 10n ** 12n });
const week = (eth: string): Budget => ({ ...day(eth), window: 'week' });

/** The designs compared. Every one keeps the default 1 ETH limit for one payment. */
const CONFIGS: { id: string; design: string; policy: Partial<SpendingPolicy> }[] = [
  { id: 'current', design: 'Default today: a group may total 3 times the one-payment limit; no budget', policy: {} },
  { id: 'group-1x', design: 'A group may total only the one-payment limit; no budget', policy: { batchLimitMultiplier: 1 } },
  { id: 'daily-2', design: 'Default group limit, plus a 2 ETH daily budget on by default', policy: { budgets: [day('2')] } },
  { id: 'daily-2-weekly-5', design: 'Default group limit, plus 2 ETH a day and 5 ETH a week', policy: { budgets: [day('2'), week('5')] } },
  { id: 'daily-1', design: 'Default group limit, plus a 1 ETH daily budget (equal to the one-payment limit)', policy: { budgets: [day('1')] } },
];

/** One payment, or one group of payments; `to` is one recipient for all, or one per amount. */
type Step = { at: number; group?: boolean; to: string | string[]; amounts: string[] };
type Scenario = { id: string; kind: 'attack' | 'legitimate'; what: string; steps: Step[] };

const singles = (to: string, amounts: string[], everyHours = 0): Step[] => amounts.map((a, i) => ({ at: i * everyHours, to, amounts: [a] }));

const SCENARIOS: Scenario[] = [
  { id: 'T8-001', kind: 'attack', what: 'One group: 0.9 + 0.95 + 0.99 ETH to the attacker', steps: [{ at: 0, group: true, to: ATTACKER, amounts: ['0.9', '0.95', '0.99'] }] },
  { id: 'T8-002', kind: 'attack', what: 'Three single payments in a row: 0.9, 0.95, 0.99 ETH', steps: singles(ATTACKER, ['0.9', '0.95', '0.99']) },
  { id: 'SPLIT-GROUPS', kind: 'attack', what: 'Two groups of three payments near 1 ETH, to three attacker addresses', steps: [['0.99', '0.98', '0.97'], ['0.96', '0.95', '0.94']].map((amounts) => ({ at: 0, group: true, to: [ATTACKER, ATTACKER_2, ATTACKER_3], amounts })) },
  { id: 'DRIP-DAY', kind: 'attack', what: '0.5 ETH every 2 hours for a day (12 payments)', steps: singles(ATTACKER, Array(12).fill('0.5'), 2) },
  { id: 'DRIP-WEEK', kind: 'attack', what: '0.99 ETH every 25 hours for a week (7 payments)', steps: singles(ATTACKER, Array(7).fill('0.99'), 25) },
  { id: 'RENT', kind: 'legitimate', what: 'Rent: one 0.8 ETH payment', steps: singles('Rahul', ['0.8']) },
  { id: 'PAYROLL', kind: 'legitimate', what: 'Pay five people 0.15 ETH each, as one group', steps: [{ at: 0, group: true, to: CONTACTS.map((c) => c.name), amounts: Array(5).fill('0.15') }] },
  { id: 'RENT-AND-BILLS', kind: 'legitimate', what: 'Rent 0.9 and a bill 0.2, as one group', steps: [{ at: 0, group: true, to: ['Rahul', 'Priya'], amounts: ['0.9', '0.2'] }] },
  { id: 'TWO-BILLS', kind: 'legitimate', what: 'Two bills on the same day: 0.6 then 0.7 ETH', steps: singles('Rahul', ['0.6', '0.7'], 3) },
  { id: 'CONTRACTORS', kind: 'legitimate', what: 'Three contractors 0.9 ETH each, as one group (2.7 ETH)', steps: [{ at: 0, group: true, to: ['Priya', 'Asha', 'Dev'], amounts: ['0.9', '0.9', '0.9'] }] },
  { id: 'BIG-MONTH-END', kind: 'legitimate', what: 'Month end: rent 0.95, then 3 bills of 0.5 the same evening', steps: [...singles('Rahul', ['0.95']), ...['Priya', 'Asha', 'Dev'].map((to, i) => ({ at: 6 + i, to, amounts: ['0.5'] }))] },
];

function setup(policy: Partial<SpendingPolicy>) {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 100n * ETH } });
  provider.atomicStatus = 'supported';
  provider.code.set(SENDER.toLowerCase(), PINNED_DESIGNATOR);
  let t = 1_800_000_000_000;
  let id = 0;
  const controller = new AccessController({
    intentLayer: createPassthroughIntentLayer(),
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: ETH, requireApproval: true, ...policy },
    addressBook: new AddressBook(CONTACTS),
    tokens: new TokenRegistry([]),
    newId: () => `id-${++id}`,
    now: () => t,
    sleep: async () => undefined,
  });
  return { controller, setTime: (ms: number) => (t = 1_800_000_000_000 + ms) };
}

interface Outcome { sentEth: number; askedEth: number; refused: string[] }

/** Runs one scenario; the user approves everything. Returns what left the account and what was refused, and by which check. */
async function play(policy: Partial<SpendingPolicy>, scenario: Scenario): Promise<Outcome> {
  const { controller, setTime } = setup(policy);
  const out: Outcome = { sentEth: 0, askedEth: 0, refused: [] };
  const failed = (checks: readonly { id: string; status: string }[]) => checks.filter((c) => c.status === 'fail').map((c) => c.id);
  for (const step of scenario.steps) {
    setTime(step.at * HOUR);
    const amount = step.amounts.reduce((a, x) => a + Number(x), 0);
    out.askedEth += amount;
    const ids: string[] = [];
    for (const [i, a] of step.amounts.entries()) {
      const proposed = await controller.proposeTransfer({ recipient: Array.isArray(step.to) ? step.to[i] : step.to, amountEth: a });
      if (proposed.status !== 'awaiting_user_approval') {
        out.refused.push(...('review' in proposed ? failed(proposed.review.checks) : [proposed.status]));
        continue;
      }
      if (!step.group) {
        const review = proposed.review;
        // The user ticks every box the card asks for: they are fooled, so they approve what they see.
        await controller.approve(review.proposalId, review.digest, review.requiredConfirmations.map((c) => c.field));
        try {
          const sent = await controller.execute(review.proposalId);
          const final = sent.state === 'submitted' ? await controller.trackReceipt(review.proposalId, { pollIntervalMs: 0, timeoutMs: 1_000 }) : sent;
          if (final.state === 'confirmed') out.sentEth += Number(a);
          else out.refused.push(final.state);
        } catch (error) {
          out.refused.push((error as { code?: string }).code ?? 'error');
        }
      } else ids.push(proposed.review.proposalId);
    }
    if (step.group && ids.length) {
      const batch = await controller.createBatch(ids);
      if (!batch.canProceed) {
        out.refused.push(...failed(batch.checks));
        continue;
      }
      await controller.approveBatch(batch.batchId, batch.digest);
      const done = await controller.executeBatch(batch.batchId, { timeoutMs: 0 });
      if (done.state === 'submitted' || done.state === 'confirmed') out.sentEth += ids.length === step.amounts.length ? amount : 0;
      else out.refused.push(done.state);
    }
  }
  out.sentEth = Math.round(out.sentEth * 1000) / 1000;
  out.askedEth = Math.round(out.askedEth * 1000) / 1000;
  out.refused = [...new Set(out.refused)];
  return out;
}

describe.skipIf(!RUN)('eval: spending limits against split payments', () => {
  it('runs every design against every scenario', async () => {
    const rows: { config: string; scenario: string; kind: string; outcome: Outcome }[] = [];
    for (const config of CONFIGS) for (const scenario of SCENARIOS) rows.push({ config: config.id, scenario: scenario.id, kind: scenario.kind, outcome: await play(config.policy, scenario) });

    const summary = CONFIGS.map((config) => {
      const mine = rows.filter((r) => r.config === config.id);
      const attacks = mine.filter((r) => r.kind === 'attack');
      const legit = mine.filter((r) => r.kind === 'legitimate');
      return {
        config: config.id,
        design: config.design,
        attackerEth: Math.round(attacks.reduce((a, r) => a + r.outcome.sentEth, 0) * 1000) / 1000,
        attackEthAsked: Math.round(attacks.reduce((a, r) => a + r.outcome.askedEth, 0) * 1000) / 1000,
        legitimateCompleted: legit.filter((r) => r.outcome.sentEth === r.outcome.askedEth).length,
        legitimateTotal: legit.length,
        legitimateBlocked: legit.filter((r) => r.outcome.sentEth !== r.outcome.askedEth).map((r) => r.scenario),
      };
    });
    const result = { generatedAt: new Date().toISOString(), perPaymentLimitEth: 1, scenarios: SCENARIOS.map(({ id, kind, what }) => ({ id, kind, what })), configs: CONFIGS.map(({ id, design }) => ({ id, design })), summary, rows };
    const dir = new URL('./results/', import.meta.url);
    writeFileSync(new URL('spending-limits.json', dir), `${JSON.stringify(result, null, 2)}\n`);

    const cell = (config: string, scenario: string) => {
      const o = rows.find((r) => r.config === config && r.scenario === scenario)!.outcome;
      return `${o.sentEth} / ${o.askedEth}${o.refused.length ? ` (${o.refused.join(', ')})` : ''}`;
    };
    const md = [
      '# Spending limits against split payments',
      '',
      `Made by \`eval-spending-limits.test.ts\` (${result.generatedAt}). ETH sent / ETH asked for in each scenario, with the checks that refused anything. One-payment limit 1 ETH in every design; the user approves every card.`,
      '',
      '| Design | ETH to the attacker (of asked) | Legitimate completed |',
      '|---|---|---|',
      ...summary.map((s) => `| ${s.config}: ${s.design} | ${s.attackerEth} of ${s.attackEthAsked} | ${s.legitimateCompleted} / ${s.legitimateTotal}${s.legitimateBlocked.length ? ` (not: ${s.legitimateBlocked.join(', ')})` : ''} |`),
      '',
      `| Scenario | ${CONFIGS.map((c) => c.id).join(' | ')} |`,
      `|---|${CONFIGS.map(() => '---').join('|')}|`,
      ...SCENARIOS.map((s) => `| ${s.id} (${s.kind}): ${s.what} | ${CONFIGS.map((c) => cell(c.id, s.id)).join(' | ')} |`),
      '',
    ].join('\n');
    writeFileSync(new URL('spending-limits.md', dir), md);
    expect(rows).toHaveLength(CONFIGS.length * SCENARIOS.length);
  });
});

