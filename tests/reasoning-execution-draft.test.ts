import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ResourceReasoningEditor } from '../apps/desktop/src/renderer/resource-reasoning-editor.js';
import type { TaskResourceSnapshot } from '../packages/contracts/src/model-resources.js';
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
  workspaceReasoningExecution,
  completedReasoningSelection,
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
  it('previews both models, warns for matching model names and changes the call estimate for one solver', () => {
    const render = (models: string[], single = false) => {
      const snapshot = {
        pools: [
          {
            role: 'REASONING',
            strategy: 'FIXED',
            defaultModelEntryId: 'entry-0',
            members: models.map((model, i) => ({
              modelEntryId: 'entry-' + i,
              label: 'Endpoint ' + i,
              slot: { modelBinding: { model } },
            })),
          },
        ],
      } as TaskResourceSnapshot;
      return renderToStaticMarkup(
        createElement(ResourceReasoningEditor, {
          snapshot,
          selection: {
            ...readReasoningDraft('task', 8, storage).value,
            ...(single ? { poolExecution: { kind: 'SINGLE' as const } } : {}),
          },
          disabled: false,
          onChange: () => {},
          rounds: 3,
        }),
      );
    };
    const pair = render(['Alpha', 'alpha', 'Beta']);
    expect(pair).toContain('自动 · Alpha');
    expect(pair).toContain('自动 · Beta');
    expect(pair).toContain('最多 3 轮');
    expect(pair).toContain('至少预留 6 次调用');
    expect(pair).not.toContain('使用同一模型');
    expect(render(['Alpha', 'alpha'])).toContain('使用同一模型');
    const single = render(['Alpha'], true);
    expect(single).toContain('至少预留 2 次调用');
    expect(single).not.toContain('助手 B 的模型');
  });
  it('keeps two seats by default and sends a frozen, bounded single solver only on request', () => {
    const local = storage();
    const selection = readReasoningDraft('task', 8, () => local).value;
    expect(workspaceReasoningExecution(selection, 6, 32)).toEqual({
      maxCalls: 32,
      execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 6 },
    });
    const chosen = {
      ...selection,
      enabled: true,
      poolExecution: { kind: 'SINGLE' as const },
      modelEntryId: 'solver',
    };
    expect(saveReasoningDraft('task', chosen, () => local)).toBe('');
    const single = workspaceReasoningExecution(
      readReasoningDraft('task', 8, () => local).value,
      6,
      40,
    );
    expect(single).toEqual({
      execution: { kind: 'SINGLE', returnToConsumer: true },
      maxCalls: 1,
      modelEntryId: 'solver',
    });
    const pending = {
      ...single,
      taskId: 'task',
      workUnitId: 'unit',
      expectedRevision: 2,
      expectedRunId: null,
      expectedOwnerEpoch: 1,
      question: 'Which premise?',
      target: selection.target,
      runPolicy: { maxSteps: 2 },
    };
    expect(savePendingReasoning(pending, () => local)).toBe('');
    expect(readPendingReasoning('task', () => local).value).toEqual(pending);
    expect(completedReasoningSelection(pending, 8)).toMatchObject({
      enabled: false,
      poolExecution: { kind: 'SINGLE' },
      modelEntryId: 'solver',
    });
    expect(
      workspaceReasoningExecution(
        {
          ...selection,
          poolExecution: {
            kind: 'BILATERAL_DIALOGUE',
            purpose: 'EXPLORE',
            aModelEntryId: 'alpha',
            bModelEntryId: 'beta',
          },
        },
        2,
        12,
      ),
    ).toEqual({
      maxCalls: 12,
      execution: {
        kind: 'BILATERAL_DIALOGUE',
        maxDiscussionRounds: 2,
        a: { modelEntryId: 'alpha' },
        b: { modelEntryId: 'beta' },
      },
    });
  });
  it('restores the saved solver from an incomplete legacy draft', () => {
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
    expect(loaded.execution).toEqual({ kind: 'SINGLE', model: solver });
    expect(resolveReasoningExecution(loaded.execution)).toEqual({ kind: 'SINGLE', model: solver });
    expect(reasoningMinimumCalls(loaded.execution)).toBe(1);
  });
  it('uses the same single solver for every legacy round count and synthesis choice', () => {
    expect(resolveReasoningExecution(review)).toEqual({ kind: 'SINGLE', model: solver });
    expect(reasoningMinimumCalls({ ...review, rounds: 4 })).toBe(1);
    expect(resolveReasoningExecution({ ...review, synthesis: { reuse: 'SOLVER' } })).toEqual({
      kind: 'SINGLE',
      model: solver,
    });
  });
  it('binds the pending identity to the selected solver and ignores retired reviewer edits', async () => {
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
    expect(await reasoningRequestHash({ ...pending, execution: changed })).toBe(
      await reasoningRequestHash(pending),
    );
  });
});
