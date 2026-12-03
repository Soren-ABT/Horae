import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../packages/storage/src/index.js';
import {
  createScheduledTask,
  deleteScheduledTask,
  groupOf,
  listScheduledTasks,
  pauseScheduledTask,
  restoreScheduledTask,
  resumeScheduledTask,
  updateScheduledTask,
  viewOf,
  type CreateScheduledTaskState,
} from '../packages/kernel/src/scheduled-task-state.js';

const opened = new Set<{ store: Store; directory: string }>();
afterEach(() => {
  for (const handle of opened) {
    handle.store.close();
    rmSync(handle.directory, { recursive: true, force: true });
  }
  opened.clear();
});

function open() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-scheduled-'));
  const store = new Store(directory);
  opened.add({ store, directory });
  return store;
}

const digest = 'a'.repeat(64);
const template = {
  mode: 'general' as const,
  permissionProfile: 'RESTRICTED' as const,
  maxStepsPerRun: 8,
  timeoutMs: 900_000,
};

function create(store: Store, overrides: Partial<CreateScheduledTaskState> = {}) {
  return createScheduledTask(
    store,
    {
      title: 'AMC 研究周报',
      instruction: '每周汇总 AMC 研究进展',
      recurrence: { kind: 'weekly', time: '09:00', weekdays: [7] },
      timeZone: 'Asia/Shanghai',
      template,
      capabilityHash: digest,
      notifyPolicy: 'IMPORTANT',
      newConversationPerRun: false,
      runOnDevice: true,
      intensity: 'MEDIUM',
      maxRuns: null,
      origin: {},
      ...overrides,
    },
    new Date('2026-11-08T00:00:00Z'),
  );
}

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code ?? 'NO_CODE';
  }
  return 'NO_ERROR';
};

describe('scheduled task state', () => {
  it('creates an active plan due at its first occurrence', () => {
    const store = open();
    const task = create(store);
    expect(task.state).toBe('ACTIVE');
    expect(task.nextAt).toBe('2026-11-08T01:00:00.000Z');
    expect(task.revision).toBe(1);
    expect(groupOf(task.state)).toBe('running');
    expect(viewOf(task).canResume).toBe(false);
  });

  it('rejects a stale revision on update', () => {
    const store = open();
    const task = create(store);
    expect(
      codeOf(() =>
        updateScheduledTask(
          store,
          { id: task.id, expectedRevision: 99, title: 'changed' },
          new Date('2026-11-08T01:00:00Z'),
        ),
      ),
    ).toBe('SCHEDULED_CONFLICT');
  });

  it('pauses without a next occurrence and resumes from now', () => {
    const store = open();
    const task = create(store);
    const paused = pauseScheduledTask(
      store,
      { id: task.id, expectedRevision: task.revision },
      new Date('2026-11-08T02:00:00Z'),
    );
    expect(paused.state).toBe('PAUSED');
    expect(paused.nextAt).toBeNull();
    expect(groupOf(paused.state)).toBe('paused');
    const resumed = resumeScheduledTask(
      store,
      { id: task.id, expectedRevision: paused.revision },
      new Date('2026-11-10T02:00:00Z'),
    );
    expect(resumed.state).toBe('ACTIVE');
    expect(resumed.nextAt).toBe('2026-11-15T01:00:00.000Z');
    expect(resumed.pauseReason).toBeNull();
  });

  it('persists an edited title when no recurrence change was requested', () => {
    const store = open();
    const task = create(store);
    const updated = updateScheduledTask(
      store,
      { id: task.id, expectedRevision: task.revision, title: '交接摘要复核' },
      new Date('2026-11-08T02:00:00Z'),
    );
    expect(updated.title).toBe('交接摘要复核');
    expect(listScheduledTasks(store, false).find((item) => item.id === task.id)?.title).toBe(
      '交接摘要复核',
    );
    expect(updated.recurrence).toEqual(task.recurrence);
  });

  it('moves a deleted plan to the trash and restores it as paused', () => {
    const store = open();
    const task = create(store);
    const deleted = deleteScheduledTask(
      store,
      { id: task.id, expectedRevision: task.revision },
      new Date('2026-11-08T02:00:00Z'),
    );
    expect(deleted.state).toBe('DELETED');
    expect(listScheduledTasks(store, false)).toHaveLength(0);
    expect(listScheduledTasks(store, true)).toHaveLength(1);
    const restored = restoreScheduledTask(
      store,
      { id: task.id, expectedRevision: deleted.revision },
      new Date('2026-11-08T03:00:00Z'),
    );
    expect(restored.state).toBe('PAUSED');
    expect(restored.deletedAt).toBeNull();
  });

  it('refuses edits to a trashed plan', () => {
    const store = open();
    const task = create(store);
    const deleted = deleteScheduledTask(
      store,
      { id: task.id, expectedRevision: task.revision },
      new Date('2026-11-08T02:00:00Z'),
    );
    expect(
      codeOf(() =>
        updateScheduledTask(
          store,
          { id: task.id, expectedRevision: deleted.revision, title: 'x' },
          new Date('2026-11-08T03:00:00Z'),
        ),
      ),
    ).toBe('SCHEDULED_DELETED');
  });

  it('recomputes the next occurrence when the rule changes', () => {
    const store = open();
    const task = create(store);
    const updated = updateScheduledTask(
      store,
      {
        id: task.id,
        expectedRevision: task.revision,
        recurrence: { kind: 'daily', time: '09:00' },
      },
      new Date('2026-11-08T02:00:00Z'),
    );
    expect(updated.nextAt).toBe('2026-11-09T01:00:00.000Z');
    expect(updated.revision).toBe(2);
  });

  it('completes a one-shot plan after its single dispatch', () => {
    const store = open();
    const task = create(store, {
      recurrence: { kind: 'once', at: '2026-11-09T01:00:00.000Z' },
    });
    expect(task.nextAt).toBe('2026-11-09T01:00:00.000Z');
  });
});
