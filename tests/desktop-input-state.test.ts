import { describe, expect, it, vi } from 'vitest';
import { ScopedPendingActions } from '../apps/desktop/src/renderer/scoped-pending.js';
import {
  clearPendingSubmission,
  readGoalDraft,
  readMessageDraft,
  readPendingSubmission,
  saveGoalDraft,
  saveMessageDraft,
  savePendingSubmission,
  readFirstSend,
  saveFirstSend,
  clearFirstSend,
} from '../apps/desktop/src/renderer/draft-storage.js';
import { stopIsConfirmed } from '../apps/desktop/src/renderer/task-stop-controls.js';
import type { SubmitUserMessageInput, UserTaskView } from '../packages/contracts/src/user-task.js';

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
const submission: SubmitUserMessageInput = {
  submissionId: 'submit-1',
  taskId: 'task-1',
  message: 'Check the original experimental evidence.',
  intent: 'QUEUE',
  expectedInputVersion: 2,
  expectedContractVersion: 1,
  expectedAuthorizationVersion: 3,
  expectedOwnerEpoch: 4,
  expectedRunId: 'run-1',
  runPolicy: { maxSteps: 2 },
};

describe('first send recovery identity', () => {
  it('reads an old reasoning request unchanged for receipt recovery but rejects a fresh legacy save', () => {
    const local = storage();
    const legacy = {
      requestId: 'old-request',
      taskId: 'old-task',
      presetId: 'old-preset',
      presetRevision: 1,
      mode: 'reasoning',
      goal: 'Recover the already submitted question without creating new authority.',
    };
    local.data.set('horae.pending-first-send.v1', JSON.stringify({ version: 1, value: legacy }));
    const original = local.data.get('horae.pending-first-send.v1');
    expect(readFirstSend(() => local)).toEqual({ value: legacy, error: '' });
    expect(saveFirstSend(legacy, () => local)).toContain('格式无效');
    expect(local.data.get('horae.pending-first-send.v1')).toBe(original);
  });
  it('restores the exact task, preset version and goal without granting a fresh identity', () => {
    const local = storage(),
      input = {
        requestId: 'initial-request',
        taskId: 'initial-task',
        presetId: 'preset-a',
        presetRevision: 2,
        goal: 'Preserve the original evidence.',
        mode: 'research' as const,
        hardConstraints: [{ id: 'source', text: 'Do not manufacture references.' }],
      };
    expect(saveFirstSend(input, () => local)).toBe('');
    expect(readFirstSend(() => local).value).toEqual(input);
    local.data.set(
      'horae.goal-draft.v1',
      JSON.stringify({
        version: 1,
        value: { mode: 'coding', rootGoal: 'A different unsent goal', hardConstraints: [] },
      }),
    );
    expect(readFirstSend(() => local).value).toEqual(input);
    expect(clearFirstSend(() => local)).toBe('');
    expect(readFirstSend(() => local).value).toBeNull();
  });
  it('fails visibly if the pending first send cannot be persisted', () => {
    const local = storage();
    expect(
      saveFirstSend(
        {
          requestId: 'initial-request',
          taskId: 'initial-task',
          presetId: 'preset-a',
          presetRevision: 1,
          goal: 'Goal',
        },
        () => ({
          ...local,
          setItem: () => {
            throw new Error('full');
          },
        }),
      ),
    ).toContain('尚未保存');
    expect(readFirstSend(() => local).value).toBeNull();
  });
});

describe('scoped desktop pending actions', () => {
  it('submits stop while an unrelated import/read/run remains unresolved', async () => {
    const actions = new ScopedPendingActions();
    const never = () => new Promise<void>(() => {});
    void actions.run('screen:library', 'library-import', never);
    void actions.run('task:task-1', 'artifact', never);
    void actions.run('task:task-1', 'start-user', never);
    const stop = vi.fn(async () => 'committed');
    expect(await actions.run('task:task-1', 'stop-CANCEL', stop)).toBe('committed');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(actions.getSnapshot().map((item) => item.label)).toEqual([
      'library-import',
      'artifact',
      'start-user',
    ]);
  });
  it('deduplicates a pending action without sharing the lock across tasks or actions', async () => {
    const actions = new ScopedPendingActions();
    let finish!: () => void;
    const first = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const pending = actions.run('task:a', 'submit-user', first);
    const duplicate = actions.run('task:a', 'submit-user', async () => {
      throw new Error('duplicate dispatch');
    });
    expect(duplicate).toBe(pending);
    await actions.run('task:b', 'submit-user', async () => {});
    expect(first).toHaveBeenCalledTimes(1);
    expect(actions.getSnapshot()).toEqual([{ scope: 'task:a', label: 'submit-user' }]);
    finish();
    await pending;
    expect(actions.getSnapshot()).toEqual([]);
  });
  it('releases only the failed action, preserving independent pending control', async () => {
    const actions = new ScopedPendingActions();
    void actions.run('task:a', 'stop-CANCEL', () => new Promise<void>(() => {}));
    await expect(
      actions.run('task:a', 'artifact', async () => {
        throw new Error('unreadable');
      }),
    ).rejects.toThrow('unreadable');
    expect(actions.getSnapshot()).toEqual([{ scope: 'task:a', label: 'stop-CANCEL' }]);
  });
});

describe('local drafts and submission recovery', () => {
  it('restores drafts without submitting or mixing tasks and retains frozen retry identity', () => {
    const local = storage();
    expect(saveMessageDraft('task-1', 'new unsent message', () => local)).toBe('');
    expect(savePendingSubmission(submission, () => local)).toBe('');
    expect(readMessageDraft('task-1', () => local).value).toBe('new unsent message');
    expect(readMessageDraft('task-2', () => local).value).toBe('');
    const restored = readPendingSubmission('task-1', () => local).value;
    expect(restored).toEqual(submission);
    saveMessageDraft('task-1', 'a later local edit', () => local);
    expect(readPendingSubmission('task-1', () => local).value).toEqual(restored);
    expect(clearPendingSubmission('task-1', () => local)).toBe('');
    expect(readPendingSubmission('task-1', () => local).value).toBeNull();
    expect(readMessageDraft('task-1', () => local).value).toBe('a later local edit');
  });
  it('does not interpret corrupt or cross-task stored data as an authorized submission', () => {
    const local = storage();
    local.setItem(
      'horae.pending-submission.v1:task-2',
      JSON.stringify({ version: 1, value: submission }),
    );
    expect(readPendingSubmission('task-2', () => local)).toMatchObject({ value: null });
    expect(readPendingSubmission('task-2', () => local).error).not.toBe('');
    local.setItem('horae.goal-draft.v1', '{invalid');
    expect(readGoalDraft(() => local).value.rootGoal).toBe('');
    expect(readGoalDraft(() => local).error).not.toBe('');
  });
  it('shows actual persistence failure and refuses invalid or oversized execution envelopes', () => {
    const local = storage();
    const blocked = {
      ...local,
      setItem: () => {
        throw new Error('quota exceeded');
      },
    };
    expect(saveMessageDraft('task-1', 'must not claim saved', () => blocked)).not.toBe('');
    expect(savePendingSubmission(submission, () => blocked)).not.toBe('');
    expect(readPendingSubmission('task-1', () => local).value).toBeNull();
    expect(
      savePendingSubmission({ ...submission, message: '研'.repeat(22000) }, () => local),
    ).not.toBe('');
    expect(savePendingSubmission({ ...submission, intent: 'SAVE' }, () => local)).not.toBe('');
  });
  it('persists a new-task draft as view data without model/tool authorization fields', () => {
    const local = storage();
    const goal = {
      mode: 'research' as const,
      rootGoal: 'Compare source evidence',
      hardConstraints: ['Keep negative findings.'],
      connectionKey: 'connection-1:2',
    };
    expect(saveGoalDraft(goal, () => local)).toBe('');
    expect(readGoalDraft(() => local).value).toEqual(goal);
  });
});

describe('stop confirmation facts', () => {
  const target = {
    taskId: 'task-1',
    expectedRunId: 'run-1',
    expectedOwnerEpoch: 4,
    action: 'CANCEL' as const,
  };
  const stopped = (): UserTaskView =>
    ({
      view: { task: { id: 'task-1', status: 'CANCELLED' }, operations: [], budget: { unknown: 0 } },
      run: { id: 'run-1', state: 'STOPPED' },
      toolRequests: [],
    }) as unknown as UserTaskView;
  it('requires both task control and effect/billing reconciliation, not just CANCELLED', () => {
    expect(stopIsConfirmed(target, stopped(), false)).toBe(true);
    expect(stopIsConfirmed(target, stopped(), true)).toBe(false);
    const unknown = stopped();
    unknown.view.budget.unknown = 1;
    expect(stopIsConfirmed(target, unknown, false)).toBe(false);
    const dispatched = stopped();
    dispatched.view.operations = [{ status: 'DISPATCHED' }] as UserTaskView['view']['operations'];
    expect(stopIsConfirmed(target, dispatched, false)).toBe(false);
    const recovery = stopped();
    recovery.toolRequests = [{ state: 'RECOVERY_REQUIRED' }] as UserTaskView['toolRequests'];
    expect(stopIsConfirmed(target, recovery, false)).toBe(false);
  });
  it('never confirms a different run or an in-flight pause', () => {
    const next = stopped();
    next.run!.id = 'successor-run';
    expect(stopIsConfirmed(target, next, false)).toBe(false);
    const pausing = stopped();
    pausing.run!.state = 'PAUSING';
    expect(stopIsConfirmed({ ...target, action: 'PAUSE' }, pausing, false)).toBe(false);
    pausing.run!.state = 'PAUSED';
    expect(stopIsConfirmed({ ...target, action: 'PAUSE' }, pausing, false)).toBe(true);
  });
});
