import { describe, expect, it } from 'vitest';
import {
  completedReasoningSelection,
  readReasoningDraft,
  saveReasoningDraft,
  savePendingReasoning,
  readPendingReasoning,
  clearPendingReasoning,
  reasoningRequestHash,
  readReasoningAnswer,
  saveReasoningAnswer,
} from '../apps/desktop/src/renderer/reasoning-draft.js';
import { readMessageDraft, saveMessageDraft } from '../apps/desktop/src/renderer/draft-storage.js';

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
describe('unsent reasoning selection', () => {
  it('preserves the routing choice across reload without copying or clearing the question', () => {
    const local = storage();
    saveMessageDraft('task-a', 'Under assumptions A and B, check bound C.', () => local);
    expect(saveReasoningDraft('task-a', { enabled: true, maxCalls: 4 }, () => local)).toBe('');
    expect(readReasoningDraft('task-a', 9, () => local).value).toEqual({
      enabled: true,
      maxCalls: 4,
      target: { kind: 'ROOT' },
      runMaxSteps: 8,
    });
    expect(readReasoningDraft('task-b', 9, () => local).value).toEqual({
      enabled: false,
      maxCalls: 9,
      target: { kind: 'ROOT' },
      runMaxSteps: 8,
    });
    saveReasoningDraft('task-a', { enabled: false, maxCalls: 4 }, () => local);
    expect(readMessageDraft('task-a', () => local).value).toBe(
      'Under assumptions A and B, check bound C.',
    );
  });
  it('reports malformed routing state instead of silently selecting ordinary submission', () => {
    const local = storage();
    local.data.set(
      'horae.reasoning-draft.v1:task-a',
      '{"version":1,"value":{"enabled":true,"maxCalls":0}}',
    );
    const malformed = local.data.get('horae.reasoning-draft.v1:task-a');
    expect(readReasoningDraft('task-a', 3, () => local).error).toContain('明确选择');
    expect(local.data.get('horae.reasoning-draft.v1:task-a')).toBe(malformed);
    expect(saveReasoningDraft('task-a', { enabled: true, maxCalls: 3 }, () => local)).toBe('');
    expect(readReasoningDraft('task-a', 3, () => local).error).toBe('');
  });
  it('does not overwrite a saved choice when persistence fails or the limit is invalid', () => {
    const local = storage();
    saveReasoningDraft('task-a', { enabled: true, maxCalls: 4 }, () => local);
    expect(saveReasoningDraft('task-a', { enabled: false, maxCalls: 33 }, () => local)).toContain(
      '整数',
    );
    expect(
      saveReasoningDraft('task-a', { enabled: false, maxCalls: 4 }, () => ({
        ...local,
        setItem: () => {
          throw new Error('full');
        },
      })),
    ).toContain('尚未保存');
    expect(readReasoningDraft('task-a', 2, () => local).value).toEqual({
      enabled: true,
      maxCalls: 4,
      target: { kind: 'ROOT' },
      runMaxSteps: 8,
    });
  });
});
describe('local reasoning answer recovery', () => {
  it('keeps a local answer scoped to its unit and freezes the original control fence', () => {
    const local = storage(),
      command = {
        taskId: 'task-a',
        workUnitId: 'unit-a',
        expectedRevision: 4,
        expectedEpoch: 2,
        action: 'ANSWER' as const,
        message: 'Assumption A holds.',
      };
    const state = {
      text: 'Assumption A holds.',
      pending: { command, existingIds: ['old-answer'] },
    };
    expect(saveReasoningAnswer('task-a', 'unit-a', state, () => local)).toBe('');
    expect(readReasoningAnswer('task-a', 'unit-a', () => local).value).toEqual(state);
    expect(readReasoningAnswer('task-a', 'unit-b', () => local).value.pending).toBeNull();
    saveReasoningAnswer(
      'task-a',
      'unit-a',
      { ...state, text: 'A later unsent answer' },
      () => local,
    );
    expect(readReasoningAnswer('task-a', 'unit-a', () => local).value.pending?.command).toEqual(
      command,
    );
    expect(saveReasoningAnswer('task-b', 'unit-a', state, () => local)).toContain('不匹配');
  });
});
const pendingInput = {
  taskId: 'task-a',
  workUnitId: 'unit-a',
  expectedRevision: 2,
  expectedRunId: null,
  expectedOwnerEpoch: 1,
  question: 'Under assumptions A/B, is bound C valid?',
  target: { kind: 'ROOT' as const },
  maxCalls: 4,
  runPolicy: { maxSteps: 8 },
};
describe('reasoning start recovery', () => {
  it('restores ordinary composing after a discussion authorized for more than 32 calls', () => {
    const local = storage();
    const selection = completedReasoningSelection(
      {
        ...pendingInput,
        maxCalls: 40,
        runPolicy: { maxSteps: 40 },
        execution: { kind: 'BILATERAL_DIALOGUE', purpose: 'EXPLORE', minDiscussionRounds: 4 },
      },
      1,
    );
    expect(saveReasoningDraft('task-a', selection, () => local)).toBe('');
    expect(readReasoningDraft('task-a', 4, () => local)).toMatchObject({
      value: { enabled: false, target: { kind: 'ROOT' } },
      error: '',
    });
  });

  it('preserves the exact fences, question, target and bounded authorization while the draft changes', async () => {
    const local = storage();
    expect(savePendingReasoning(pendingInput, () => local)).toBe('');
    saveMessageDraft('task-a', 'A later unsent question', () => local);
    expect(readPendingReasoning('task-a', () => local).value).toEqual(pendingInput);
    expect(readPendingReasoning('task-b', () => local).value).toBeNull();
    const originalHash = await reasoningRequestHash(pendingInput);
    expect(originalHash).toHaveLength(64);
    expect(
      await reasoningRequestHash({ ...pendingInput, question: 'A different question' }),
    ).not.toBe(originalHash);
    expect(await reasoningRequestHash({ ...pendingInput, expectedRevision: 3 })).not.toBe(
      originalHash,
    );
    expect(clearPendingReasoning('task-a', () => local)).toBe('');
    expect(readPendingReasoning('task-a', () => local).value).toBeNull();
    expect(readMessageDraft('task-a', () => local).value).toBe('A later unsent question');
  });
  it('does not overwrite malformed or cross-task pending identities while merely reading', () => {
    const local = storage();
    local.data.set(
      'horae.pending-reasoning.v1:task-b',
      JSON.stringify({ version: 1, value: pendingInput }),
    );
    const raw = local.data.get('horae.pending-reasoning.v1:task-b');
    expect(readPendingReasoning('task-b', () => local).error).toContain('无法核对');
    expect(local.data.get('horae.pending-reasoning.v1:task-b')).toBe(raw);
  });
  it('fails before dispatch can be attempted if the frozen identity cannot be persisted', () => {
    const local = storage();
    expect(
      savePendingReasoning(pendingInput, () => ({
        ...local,
        setItem: () => {
          throw new Error('full');
        },
      })),
    ).toContain('未发送');
    expect(readPendingReasoning('task-a', () => local).value).toBeNull();
  });
});
