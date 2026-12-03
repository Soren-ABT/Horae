import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../packages/storage/src/index.js';
import { scheduledRecoveryIssues } from '../packages/kernel/src/scheduled-records.js';
import { reconcileScheduledRuns } from '../packages/kernel/src/scheduled-recovery.js';
import {
  createScheduledTask,
  pendingScheduledRuns,
  readScheduledTask,
  readScheduledRun,
  tickScheduledTasks,
} from '../packages/kernel/src/scheduled-task-state.js';

const opened: Array<{ store: Store; directory: string }> = [];
afterEach(() => {
  for (const handle of opened.splice(0)) {
    handle.store.close();
    rmSync(handle.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-scheduled-recovery-'));
  const handle = { store: new Store(directory), directory };
  opened.push(handle);
  const create = () =>
    createScheduledTask(
      handle.store,
      {
        title: 'Recovery fixture',
        instruction: 'Summarize supplied sources',
        recurrence: { kind: 'interval', everyMinutes: 5 },
        timeZone: 'UTC',
        template: {
          mode: 'general',
          permissionProfile: 'RESTRICTED',
          maxStepsPerRun: 8,
          timeoutMs: 900000,
        },
        capabilityHash: 'b'.repeat(64),
        notifyPolicy: 'IMPORTANT',
        newConversationPerRun: true,
        runOnDevice: true,
        intensity: 'MEDIUM',
        maxRuns: null,
        origin: {},
      },
      new Date('2026-11-08T00:00:00Z'),
    );
  return { handle, create };
}

describe('unreadable scheduled execution debt', () => {
  it('keeps an unknown task state visible without normalizing it to deleted', () => {
    const { handle, create } = setup(),
      task = create();
    const raw = { ...task, state: 'FUTURE_STATE' };
    handle.store.putRecord('scheduled-task', task.id, raw);
    expect(() => readScheduledTask(handle.store, task.id)).toThrow('Cannot read scheduled task');
    expect(tickScheduledTasks(handle.store, new Date('2026-11-08T00:05:00Z')).dispatched).toEqual(
      [],
    );
    expect(scheduledRecoveryIssues(handle.store)).toMatchObject([
      { recordId: task.id, scheduleId: task.id },
    ]);
    expect(handle.store.getRecord('scheduled-task', task.id)).toEqual(raw);
  });

  it('quarantines a broken run across restart, then resumes its original identity after repair', () => {
    const { handle, create } = setup(),
      task = create();
    const original = tickScheduledTasks(handle.store, new Date('2026-11-08T00:05:00Z'))
      .dispatched[0]!;
    const raw = { ...original, status: 'UNRECOGNIZED' };
    handle.store.putRecord('scheduled-run', original.id, raw);
    handle.store.close();
    handle.store = new Store(handle.directory);
    expect(pendingScheduledRuns(handle.store)).toEqual([]);
    expect(reconcileScheduledRuns(handle.store, new Date('2026-11-08T01:00:00Z'))).toEqual([]);
    expect(scheduledRecoveryIssues(handle.store)).toMatchObject([
      { recordId: original.id, scheduleId: task.id },
    ]);
    expect(() => readScheduledRun(handle.store, original.id)).toThrow('Cannot read scheduled run');
    expect(tickScheduledTasks(handle.store, new Date('2026-11-08T00:10:00Z')).dispatched).toEqual(
      [],
    );
    expect(handle.store.getRecord('scheduled-run', original.id)).toEqual(raw);
    handle.store.putRecord('scheduled-run', original.id, original);
    expect(scheduledRecoveryIssues(handle.store)).toEqual([]);
    expect(pendingScheduledRuns(handle.store).map((run) => run.id)).toEqual([original.id]);
  });

  it('keeps unrelated valid schedules working, but blocks dispatch when corrupt debt has no owner', () => {
    const { handle, create } = setup(),
      broken = create(),
      healthy = create();
    handle.store.putRecord('scheduled-run', 'broken', { id: 'broken', scheduleId: broken.id });
    const tick = tickScheduledTasks(handle.store, new Date('2026-11-08T00:05:00Z'));
    expect(tick.dispatched.map((run) => run.scheduleId)).toEqual([healthy.id]);
    handle.store.putRecord('scheduled-run', 'unknown-owner', { status: 'DISPATCHED' });
    expect(pendingScheduledRuns(handle.store)).toEqual([]);
    expect(tickScheduledTasks(handle.store, new Date('2026-11-08T00:10:00Z')).dispatched).toEqual(
      [],
    );
    expect(scheduledRecoveryIssues(handle.store)).toHaveLength(2);
  });
});
