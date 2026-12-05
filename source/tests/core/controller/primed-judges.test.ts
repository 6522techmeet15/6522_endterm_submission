import { describe, expect, it } from 'vitest';
import {
  JUDGE_MANY_MAX,
  PrimedJudges,
} from '../../../packages/core/controller/proposal-checks/primed-judges.js';
import type { JudgeAnswer, JudgeRequest } from '../../../packages/core/intent/layer.js';

const request = (i: number): JudgeRequest =>
  ({
    messages: ['Pay all payees on this invoice'],
    proposal: { recipient: `0x${String(i).padStart(40, '0')}`, amount: '0.01 ETH' },
  }) as JudgeRequest;
const yes = { verdict: 'yes' } as unknown as JudgeAnswer;

describe('PrimedJudges', () => {
  it('asks about a long batch in calls the chat server takes, two at a time, and every payment then uses its answer', async () => {
    // Live, invoice 2041: 45 payments in one call were refused (at most 10), so each was asked on its own.
    const sizes: number[] = [];
    let running = 0;
    let most = 0;
    const many = async (requests: readonly JudgeRequest[]) => {
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      if (requests.length > JUDGE_MANY_MAX || requests.length < 2) throw new Error('400');
      sizes.push(requests.length);
      return requests.map(() => yes);
    };
    let single = 0;
    const judges = new PrimedJudges(async () => {
      single++;
      return yes;
    }, many);
    const requests = Array.from({ length: 45 }, (_, i) => request(i));
    await judges.prime(requests);
    expect(sizes.sort((a, b) => a - b)).toEqual([9, 9, 9, 9, 9]);
    expect(most).toBe(2);
    for (const r of requests) expect(await judges.ask(r)).toBe(yes);
    expect(single).toBe(0);
  });

  it('never sends a call of one: 11 payments go as 6 and 5', async () => {
    const sizes: number[] = [];
    const judges = new PrimedJudges(undefined, async (requests) => {
      sizes.push(requests.length);
      return requests.map(() => yes);
    });
    await judges.prime(Array.from({ length: 11 }, (_, i) => request(i)));
    expect(sizes.sort((a, b) => a - b)).toEqual([5, 6]);
  });
});
