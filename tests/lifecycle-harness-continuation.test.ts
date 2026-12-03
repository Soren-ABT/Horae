import { expect, it } from 'vitest';
import { restoreBudget } from '../tools/lifecycle-harness-continue.mjs';
import { HarnessBudget } from '../tools/lifecycle-harness-budget.mjs';

it('restores every original HTTP attempt and its accounting without resetting inherited unknown exposure', async () => {
  const plan = {
    planHash: 'frozen',
    endpointOrigin: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    inputTokenCeiling: 262144,
    carryBudget: { httpCalls: 2, exposureMicroUsd: 43162, unknown: true },
  };
  const initial = new HarnessBudget(plan, async () => new Response('', { status: 200 }));
  const input = {
    body: JSON.stringify({ model: 'deepseek-flash', max_tokens: 1600, stream: true }),
  };
  await initial.fetch('old', 'https://api.deepseek.com/anthropic/v1/messages', input);
  initial.reconcile('old', [
    { terminal: true, hasErrors: false, nativeUsage: { input_tokens: 5, output_tokens: 2 } },
  ]);
  const original = {
    planHash: plan.planHash,
    http: initial.attempts,
    activityHttpCalls: 3,
    money: { accounting: initial.accounting, conservativeExposureMicroUsd: initial.exposure() },
  };
  const resumed = restoreBudget(plan, original, async () => new Response('', { status: 200 }));
  expect(resumed.exposure()).toBe(43166);
  await resumed.fetch('new', 'https://api.deepseek.com/anthropic/v1/messages', input);
  expect(resumed.attempts.map((a: { ordinal: number }) => a.ordinal)).toEqual([3, 4]);
  expect(resumed.accounting[0]).toEqual(initial.accounting[0]);
  expect(original.http).toHaveLength(1);
  expect(() =>
    restoreBudget(plan, {
      ...original,
      money: { ...original.money, conservativeExposureMicroUsd: 0 },
    }),
  ).toThrow('CONTINUATION_BUDGET_MISMATCH');
});

it('rejects a summary belonging to another immutable plan', () => {
  expect(() => restoreBudget({ planHash: 'original' }, { planHash: 'changed' })).toThrow(
    'CONTINUATION_SUMMARY_MISMATCH',
  );
});
