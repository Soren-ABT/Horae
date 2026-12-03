import { describe, expect, it } from 'vitest';
import { reasoningExecutionFromPreset } from '../apps/desktop/src/renderer/reasoning-preset.js';
import {
  readReasoningDraft,
  saveReasoningDraft,
  resolveReasoningExecution,
  readPendingReasoning,
  savePendingReasoning,
  reasoningRequestHash,
  reasoningMinimumCalls,
} from '../apps/desktop/src/renderer/reasoning-draft.js';
import { createCallProfile } from '../packages/contracts/src/pricing.js';
import type { FrozenPresetSlot, RunPresetVersion } from '../packages/contracts/src/navigation.js';

function slot(id: string, revision = 2): FrozenPresetSlot {
  const profile = createCallProfile({
    id: 'calls-' + id,
    provider: 'anthropic',
    model: id,
    maxOutputTokens: 8192,
  });
  return {
    modelBinding: {
      provider: 'anthropic',
      model: id,
      revision: 1,
      connectionId: id,
      connectionRevision: revision,
      endpoint: 'https://api.deepseek.com/anthropic',
      adapterProfile: 'text-single-standard-no-tools-v1',
      priceProfileId: profile.id,
      priceProfileRevision: profile.revision,
      priceProfileHash: 'a'.repeat(64),
    },
    priceProfile: profile,
    maxOutputTokens: 8192,
  };
}
function preset(patch: Partial<RunPresetVersion> = {}): RunPresetVersion {
  return {
    id: 'local-reasoning',
    revision: 3,
    name: '局部推理',
    purpose: 'REASONING',
    mode: 'general',
    primary: slot('deepseek-flash'),
    budgetMicroUsd: 100,
    maxSteps: 12,
    permissions: { workspaceEdits: false },
    approvalMode: 'ASK',
    collaboration: { kind: 'SINGLE' },
    createdAt: '2026-11-01T00:00:00.000Z',
    configArtifactHash: 'b'.repeat(64),
    ...patch,
  };
}
function storage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}
describe('saved reasoning setup and explicit SINGLE model identity', () => {
  it('routes only reasoning-purpose presets and keeps task domain separate', () => {
    expect(reasoningExecutionFromPreset(preset({ purpose: 'TASK' }))).toBeNull();
    const historical = preset();
    delete historical.purpose;
    expect(reasoningExecutionFromPreset(historical)).toBeNull();
    const value = reasoningExecutionFromPreset(preset({ mode: 'research' }));
    expect(value).toMatchObject({
      kind: 'SINGLE',
      model: { connectionId: 'deepseek-flash', connectionRevision: 2 },
    });
    expect(value).not.toHaveProperty('mode');
    expect(value).not.toHaveProperty('taskId');
  });
  it('maps the exact saved primary and critic into bounded review with primary synthesis reuse', () => {
    const critic = slot('deepseek-v4-pro', 7);
    const value = reasoningExecutionFromPreset(
      preset({ collaboration: { kind: 'PAIRED', reviewer: critic, rounds: 4 } }),
    )!;
    expect(value).toMatchObject({
      kind: 'SEQUENTIAL_REVIEW',
      rounds: 4,
      synthesis: { reuse: 'SOLVER' },
      solver: { connectionId: 'deepseek-flash', connectionRevision: 2 },
      critic: { connectionId: 'deepseek-v4-pro', connectionRevision: 7 },
    });
    expect(reasoningMinimumCalls(value)).toBe(9);
    expect(resolveReasoningExecution(value)).toMatchObject({
      kind: 'SEQUENTIAL_REVIEW',
      rounds: 4,
      synthesis: { reuse: 'SOLVER' },
    });
    expect(value).toHaveProperty('note', '推理配置：局部推理 · v3');
    expect(
      reasoningExecutionFromPreset(
        preset({ collaboration: { kind: 'PAIRED', reviewer: critic, rounds: 5 } }),
      ),
    ).toBeNull();
  });
  it.each(['DELEGATED', 'ULTRA'] as const)(
    'does not turn an invalid %s setup into recursive reasoning',
    (kind) => {
      const input = preset({
        collaboration: {
          kind,
          cluster: {
            roles: [],
            strategy: kind,
            maxActive: 2,
            maxScopes: 4,
            maxDepth: 1,
            maxTurnsPerScope: 8,
            providerConcurrency: { openai: 2, anthropic: 2, google: 2 },
            protectedRootTurns: 1,
          },
        },
      });
      expect(reasoningExecutionFromPreset(input)).toBeNull();
    },
  );
  it('persists a custom SINGLE slot across reload and disabling without falling back to the root model', () => {
    const local = storage(),
      execution = reasoningExecutionFromPreset(preset())!;
    expect(
      saveReasoningDraft(
        'task',
        { enabled: true, maxCalls: 3, runMaxSteps: 12, execution },
        () => local,
      ),
    ).toBe('');
    const loaded = readReasoningDraft('task', 1, () => local).value;
    expect(loaded.execution).toEqual(execution);
    expect(resolveReasoningExecution(loaded.execution)).toEqual(execution);
    expect(reasoningMinimumCalls(execution)).toBe(1);
    expect(saveReasoningDraft('task', { ...loaded, enabled: false }, () => local)).toBe('');
    expect(readReasoningDraft('task', 1, () => local).value.execution).toEqual(execution);
    expect(resolveReasoningExecution(undefined)).toEqual({ kind: 'SINGLE' });
  });
  it('freezes custom SINGLE selection in pending identity while a later draft switches connection revisions', async () => {
    const local = storage(),
      execution = resolveReasoningExecution(reasoningExecutionFromPreset(preset())!)!;
    const pending = {
      taskId: 'task',
      workUnitId: 'local-unit',
      expectedRevision: 4,
      expectedRunId: null,
      expectedOwnerEpoch: 1,
      question: 'Check the local bound.',
      target: { kind: 'ROOT' as const },
      maxCalls: 3,
      runPolicy: { maxSteps: 12 },
      execution,
    };
    expect(savePendingReasoning(pending, () => local)).toBe('');
    const changed = reasoningExecutionFromPreset(preset({ primary: slot('deepseek-flash', 3) }))!;
    expect(
      saveReasoningDraft('task', { enabled: true, maxCalls: 3, execution: changed }, () => local),
    ).toBe('');
    expect(readPendingReasoning('task', () => local).value).toEqual(pending);
    expect(await reasoningRequestHash(pending)).not.toBe(
      await reasoningRequestHash({ ...pending, execution: resolveReasoningExecution(changed)! }),
    );
    expect(readPendingReasoning('another-task', () => local).value).toBeNull();
  });
  it('rejects an invalid custom SINGLE source rather than silently dropping its model', () => {
    const local = storage(),
      execution = reasoningExecutionFromPreset(preset())!;
    expect(saveReasoningDraft('task', { enabled: true, maxCalls: 3, execution }, () => local)).toBe(
      '',
    );
    const original = local.getItem('horae.reasoning-draft.v1:task');
    const malformed = { ...execution, model: { connectionId: 'missing' } };
    expect(
      saveReasoningDraft(
        'task',
        { enabled: true, maxCalls: 3, execution: malformed as typeof execution },
        () => local,
      ),
    ).not.toBe('');
    expect(local.getItem('horae.reasoning-draft.v1:task')).toBe(original);
  });
});
