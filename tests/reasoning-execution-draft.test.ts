import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { CollaborationModelInputSchema } from '../packages/contracts/src/collaboration.js';
import {
  readReasoningDraft,
  saveReasoningDraft,
  resolveReasoningExecution,
  reasoningMinimumCalls,
  readPendingReasoning,
  savePendingReasoning,
  reasoningRequestHash,
  type ReasoningExecutionDraft,
} from '../apps/desktop/src/renderer/reasoning-draft.js';

type Slot = z.infer<typeof CollaborationModelInputSchema>;
function slot(id: string, provider: 'openai' | 'anthropic' | 'google'): Slot {
  const zero = { numerator: 0, denominator: 1 };
  return {
    connectionId: id,
    connectionRevision: 1,
    maxOutputTokens: 1000,
    priceProfile: {
      id: 'price-' + id,
      revision: 1,
      provider,
      model: id,
      usageProfile:
        provider === 'openai'
          ? 'openai-responses-text-v1'
          : provider === 'anthropic'
            ? 'anthropic-messages-text-v1'
            : 'google-generate-content-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: zero,
        cachedInput: zero,
        output: zero,
        cacheWriteShort: zero,
        cacheWriteLong: zero,
      },
      fixedRequestMicroUsd: 10,
      inputTokenCeiling: 100000,
      outputTokenCeiling: 1000,
      provenance: {
        kind: 'user-configured',
        reference: 'Explicit offline fixture values, no verified provider tariff.',
      },
    },
  };
}
const solver = slot('solver', 'openai'),
  critic = slot('critic', 'anthropic'),
  synthesis = slot('synthesis', 'google');
const review: ReasoningExecutionDraft = {
  kind: 'SEQUENTIAL_REVIEW',
  solver,
  critic,
  synthesis,
  rounds: 2,
};
const storage = () => {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
};
describe('explicit local reasoning execution selection', () => {
  it('keeps partially selected roles across reload without replacing the missing critic with a default', () => {
    const local = storage(),
      draft = {
        enabled: true,
        maxCalls: 5,
        runMaxSteps: 8,
        target: { kind: 'ROOT' as const },
        execution: { ...review, critic: null },
      };
    expect(saveReasoningDraft('task', draft, () => local)).toBe('');
    const loaded = readReasoningDraft('task', 1, () => local).value;
    expect(loaded.execution).toEqual(draft.execution);
    expect(resolveReasoningExecution(loaded.execution)).toBeNull();
    expect(reasoningMinimumCalls(loaded.execution)).toBe(5);
  });
  it('derives the bounded stage plan from the selected models without a second confirmation or duplicate goal', () => {
    const execution = resolveReasoningExecution(review)!;
    expect(execution).toMatchObject({
      kind: 'SEQUENTIAL_REVIEW',
      solver,
      critic,
      synthesis,
      rounds: 2,
    });
    if (execution.kind !== 'SEQUENTIAL_REVIEW') throw new Error('Missing explicit review plan');
    expect(execution.reason).toContain('显式选择 2 轮');
    expect(execution.reason).toContain('critic@v1');
    expect(execution).not.toHaveProperty('confirmed');
    expect(reasoningMinimumCalls({ ...review, rounds: 4 })).toBe(9);
    expect(resolveReasoningExecution({ ...review, synthesis: { reuse: 'SOLVER' } })).toMatchObject({
      synthesis: { reuse: 'SOLVER' },
    });
  });
  it('freezes all prices, connections and rounds in the original pending identity despite later draft edits', async () => {
    const local = storage(),
      execution = resolveReasoningExecution(review)!;
    const pending = {
      taskId: 'task',
      workUnitId: 'unit',
      expectedRevision: 4,
      expectedRunId: null,
      expectedOwnerEpoch: 1,
      question: 'Check the selected intermediate bound.',
      target: { kind: 'ROOT' as const },
      maxCalls: 5,
      runPolicy: { maxSteps: 8 },
      execution,
    };
    expect(savePendingReasoning(pending, () => local)).toBe('');
    saveReasoningDraft(
      'task',
      { enabled: true, maxCalls: 3, runMaxSteps: 4, execution: { ...review, rounds: 1 } },
      () => local,
    );
    expect(readPendingReasoning('task', () => local).value).toEqual(pending);
    expect(await reasoningRequestHash(readPendingReasoning('task', () => local).value!)).toBe(
      await reasoningRequestHash(pending),
    );
    const changed = resolveReasoningExecution({
      ...review,
      critic: { ...critic, connectionRevision: 2 },
    })!;
    expect(await reasoningRequestHash({ ...pending, execution: changed })).not.toBe(
      await reasoningRequestHash(pending),
    );
  });
});
