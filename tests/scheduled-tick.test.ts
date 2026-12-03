import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../packages/storage/src/index.js';
import {
  canDispatchScheduledRun,
  createScheduledTask,
  listScheduledSlots,
  listScheduledRuns,
  readScheduledTask,
  runScheduledTaskNow,
  settleScheduledRun,
  tickScheduledTasks,
  type CreateScheduledTaskState,
} from '../packages/kernel/src/scheduled-task-state.js';
import type { ScheduledRecurrence } from '../packages/contracts/src/scheduled-task.js';

const opened = new Set<{ store: Store; directory: string }>();
afterEach(() => {
  for (const handle of opened) {
    handle.store.close();
    rmSync(handle.directory, { recursive: true, force: true });
  }
  opened.clear();
});

function open() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-scheduled-tick-'));
  const store = new Store(directory);
  opened.add({ store, directory });
  return store;
}

const template = {
  mode: 'general' as const,
  permissionProfile: 'RESTRICTED' as const,
  maxStepsPerRun: 8,
  timeoutMs: 900_000,
};

function create(
  store: Store,
  recurrence: ScheduledRecurrence,
  overrides: Partial<CreateScheduledTaskState> = {},
) {
  return createScheduledTask(
    store,
    {
      title: 'AMC 研究周报',
      instruction: '每周汇总 AMC 研究进展',
      recurrence,
      timeZone: 'Asia/Shanghai',
      template,
      capabilityHash: 'b'.repeat(64),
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

describe('scheduled task tick', () => {
  it('dispatches once and advances the pointer', () => {
    const store = open();
    const task = create(store, { kind: 'daily', time: '09:00' });
    const result = tickScheduledTasks(store, new Date('2026-11-08T01:00:00Z'));
    expect(result.dispatched).toHaveLength(1);
    expect(result.dispatched[0]!.status).toBe('PENDING');
    expect(result.dispatched[0]!.scheduledFor).toBe('2026-11-08T01:00:00.000Z');
    const after = readScheduledTask(store, task.id)!;
    expect(after.nextAt).toBe('2026-11-09T01:00:00.000Z');
    expect(after.scheduledRunCount).toBe(1);
    expect(after.revision).toBe(2);
  });

  it('never dispatches the same occurrence twice', () => {
    const store = open();
    create(store, { kind: 'daily', time: '09:00' });
    const first = tickScheduledTasks(store, new Date('2026-11-08T01:00:00Z'));
    expect(first.dispatched).toHaveLength(1);
    const second = tickScheduledTasks(store, new Date('2026-11-08T01:00:05Z'));
    expect(second.dispatched).toHaveLength(0);
    expect(listScheduledRuns(store, first.dispatched[0]!.scheduleId)).toHaveLength(1);
  });

  it('records a dormant occurrence as missed instead of firing it late', () => {
    const store = open();
    // A weekly rule gives the newest occurrence a chance to be older than the
    // 24h catch-up horizon; a daily rule's newest slot is always fresher.
    const task = create(store, { kind: 'weekly', time: '09:00', weekdays: [7] });
    const result = tickScheduledTasks(store, new Date('2026-11-11T02:00:00Z'));
    expect(result.dispatched).toHaveLength(0);
    expect(result.missed).toHaveLength(1);
    expect(result.missed[0]!.status).toBe('MISSED');
    expect(result.missed[0]!.errorCode).toBe('MISSED_WINDOW');
    const after = readScheduledTask(store, task.id)!;
    expect(after.state).toBe('ACTIVE');
    expect(after.nextAt).toBe('2026-11-15T01:00:00.000Z');
    expect(after.scheduledRunCount).toBe(1);
  });

  it('marks a late occurrence as a catch-up run', () => {
    const store = open();
    create(store, { kind: 'daily', time: '09:00' });
    const result = tickScheduledTasks(store, new Date('2026-11-08T02:00:00Z'));
    expect(result.dispatched[0]!.trigger).toBe('CATCH_UP');
  });

  it('completes a plan that reached its run allowance', () => {
    const store = open();
    const task = create(store, { kind: 'daily', time: '09:00' }, { maxRuns: 1 });
    const result = tickScheduledTasks(store, new Date('2026-11-08T01:00:00Z'));
    expect(result.dispatched).toHaveLength(1);
    const after = readScheduledTask(store, task.id)!;
    expect(after.state).toBe('COMPLETED');
    expect(after.nextAt).toBeNull();
  });

  it('folds a successful run into the schedule counters', () => {
    const store = open();
    const task = create(store, { kind: 'daily', time: '09:00' });
    const dispatched = tickScheduledTasks(store, new Date('2026-11-08T01:00:00Z')).dispatched[0]!;
    const settled = settleScheduledRun(
      store,
      { runId: dispatched.id, status: 'SUCCEEDED', summary: 'done' },
      new Date('2026-11-08T01:05:00Z'),
    );
    expect(settled.run.status).toBe('SUCCEEDED');
    expect(settled.task!.runCount).toBe(1);
    expect(settled.task!.failureStreak).toBe(0);
    expect(settled.task!.lastStatus).toBe('SUCCEEDED');
    expect(readScheduledTask(store, task.id)!.state).toBe('ACTIVE');
  });

  it('pauses after three consecutive failures', () => {
    const store = open();
    const task = create(store, { kind: 'interval', everyMinutes: 5 });
    let next = new Date('2026-11-08T00:05:00Z');
    for (let attempt = 0; attempt < 3; attempt++) {
      const dispatched = tickScheduledTasks(store, next).dispatched[0]!;
      settleScheduledRun(store, { runId: dispatched.id, status: 'FAILED' }, next);
      next = new Date(next.getTime() + 5 * 60_000);
    }
    const after = readScheduledTask(store, task.id)!;
    expect(after.state).toBe('PAUSED');
    expect(after.pauseReason).toBe('REPEATED_FAILURE');
    expect(after.failureStreak).toBe(3);
  });

  it('creates a manual run without moving the schedule pointer', () => {
    const store = open();
    const task = create(store, { kind: 'daily', time: '09:00' });
    const run = runScheduledTaskNow(
      store,
      { id: task.id, requestId: 'manual-1' },
      new Date('2026-11-08T02:00:00Z'),
    );
    expect(run.trigger).toBe('MANUAL');
    expect(run.status).toBe('PENDING');
    expect(readScheduledTask(store, task.id)!.nextAt).toBe('2026-11-08T01:00:00.000Z');
    // A manual run is an extra run, not a cancellation of the scheduled slot:
    // the pointer still points at it, so the same tick still dispatches it once.
    const ticked = tickScheduledTasks(store, new Date('2026-11-08T02:00:01Z'));
    expect(ticked.dispatched).toHaveLength(1);
    expect(listScheduledRuns(store, task.id)).toHaveLength(2);
  });

  it('keeps a final reserved occurrence eligible for dispatch after exhausting recurrence', () => {
    const store = open();
    const task = create(store, { kind: 'once', at: '2026-11-08T09:00:00Z' });
    const ticked = tickScheduledTasks(store, new Date('2026-11-08T09:00:00Z'));
    const completed = readScheduledTask(store, task.id)!;
    expect(completed.state).toBe('COMPLETED');
    expect(ticked.dispatched).toHaveLength(1);
    expect(canDispatchScheduledRun(completed, ticked.dispatched[0]!)).toBe(true);
    expect(canDispatchScheduledRun({ ...completed, state: 'DELETED' }, ticked.dispatched[0]!)).toBe(
      false,
    );
  });

  it('links a retry of a missed final occurrence and replays its original request across clock changes', () => {
    const store = open();
    const task = create(store, { kind: 'once', at: '2026-11-08T09:00:00Z' });
    const expired = tickScheduledTasks(store, new Date('2026-11-10T10:00:00Z')).missed[0]!;
    const input = { id: task.id, requestId: 'retry-expired', missedRunId: expired.id };
    const recorded: string[] = [];
    const original = runScheduledTaskNow(store, input, new Date('2026-11-10T11:00:00Z'), (run) =>
      recorded.push(run.id),
    );
    expect(original).toMatchObject({ retryOf: expired.id, status: 'PENDING', trigger: 'MANUAL' });
    expect(canDispatchScheduledRun(readScheduledTask(store, task.id)!, original)).toBe(true);
    const replayed = runScheduledTaskNow(store, input, new Date('2026-11-10T12:00:00Z'), (run) =>
      recorded.push(run.id),
    );
    expect(replayed).toEqual(original);
    expect(recorded).toEqual([original.id]);
    expect(() =>
      runScheduledTaskNow(store, { id: task.id, requestId: input.requestId }, new Date()),
    ).toThrow('different occurrence');
    expect(listScheduledSlots(store)).toHaveLength(0);
    expect(listScheduledRuns(store, task.id)).toEqual([original, expired]);
  });
});
