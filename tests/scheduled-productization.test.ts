import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { Engine } from '../packages/kernel/src/engine.js';
import { DesktopReadModel } from '../packages/kernel/src/desktop-read.js';
import type { ScheduledFailure } from '../packages/contracts/src/scheduled-task.js';
import {
  SCHEDULED_LIMITS,
  type ScheduledRecurrence,
} from '../packages/contracts/src/scheduled-task.js';
import { localParts } from '../packages/kernel/src/recurrence.js';
import {
  ackScheduledFailure,
  chargeScheduledSlot,
  createScheduledTask,
  dailyDispatchUsage,
  listScheduledFailures,
  listScheduledRuns,
  listScheduledSlots,
  markScheduledRunDispatched,
  pendingScheduledFailures,
  readScheduledTask,
  runScheduledTaskNow,
  scheduledRunOutcome,
  settleScheduledRun,
  tickScheduledTasks,
  type CreateScheduledTaskState,
} from '../packages/kernel/src/scheduled-task-state.js';

/**
 * H-17 acceptance: every `it` below is one card counterexample, not a happy path.
 *
 * The scheduler lives in kernel state only; the control plane owns process
 * dispatch. That is why these tests can prove catch-up, slot accounting, the
 * failure ledger and approval handling without starting a daemon or a model.
 */

const opened = new Set<{ store: Store; directory: string }>();
afterEach(() => {
  for (const handle of opened) {
    handle.store.close();
    rmSync(handle.directory, { recursive: true, force: true });
  }
  opened.clear();
});

function open() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-scheduled-product-'));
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

const daily = (time = '09:00'): ScheduledRecurrence => ({ kind: 'daily', time });

function create(
  store: Store,
  recurrence: ScheduledRecurrence,
  overrides: Partial<CreateScheduledTaskState> = {},
  createdAt = new Date('2026-11-08T00:00:00Z'),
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
    createdAt,
  );
}

function settleFailed(store: Store, runId: string, code: string, at: string) {
  return settleScheduledRun(
    store,
    { runId, status: 'FAILED', errorCode: code, errorMessage: code.toLowerCase() },
    new Date(at),
  );
}

describe('H-17 accepted behaviour', () => {
  it('coalesces three missed reservations into one catch-up and reports missed ×3', () => {
    const store = open();
    const task = create(store, daily());
    const ticked = tickScheduledTasks(store, new Date('2026-11-10T02:00:00Z'));
    expect(ticked.dispatched).toHaveLength(1);
    const run = ticked.dispatched[0]!;
    expect(run.trigger).toBe('CATCH_UP');
    expect(run.status).toBe('PENDING');
    expect(run.missedCount).toBe(3);
    // One dispatch, not three: the API must not replay every skipped slot.
    expect(listScheduledRuns(store, task.id)).toHaveLength(1);
    expect(listScheduledRuns(store, task.id)[0]!.id).toBe(run.id);
    const after = readScheduledTask(store, task.id)!;
    expect(after.lastMissedCount).toBe(3);
    expect(after.missedCount).toBe(3);
    expect(after.scheduledRunCount).toBe(1);
    expect(after.nextAt).toBe('2026-11-11T01:00:00.000Z');
    // The catch-up consumes exactly one slot for the occurrence it stands for.
    expect(dailyDispatchUsage(store, '2026-11-10')).toBe(1);
    // The pointer already moved, so a second tick cannot replay the episode.
    const repeat = tickScheduledTasks(store, new Date('2026-11-11T00:30:00Z'));
    expect(repeat.dispatched).toHaveLength(0);
    expect(listScheduledRuns(store, task.id)).toHaveLength(1);
  });

  it('records a dormant episode as missed instead of firing a stale reminder', () => {
    const store = open();
    const task = create(store, { kind: 'weekly', time: '09:00', weekdays: [7] });
    const ticked = tickScheduledTasks(store, new Date('2026-11-11T02:00:00Z'));
    expect(ticked.dispatched).toHaveLength(0);
    expect(ticked.missed).toHaveLength(1);
    const run = ticked.missed[0]!;
    expect(run.status).toBe('MISSED');
    expect(run.errorCode).toBe('MISSED_WINDOW');
    expect(run.missedCount).toBe(1);
    const after = readScheduledTask(store, task.id)!;
    expect(after.lastMissedCount).toBe(1);
    expect(after.nextAt).toBe('2026-11-15T01:00:00.000Z');
    // A missed episode is not a dispatch and must not spend a slot.
    expect(listScheduledSlots(store)).toHaveLength(0);
  });

  it('charges one slot per occurrence and never charges the same slot twice', () => {
    const store = open();
    create(store, daily());
    const run = tickScheduledTasks(store, new Date('2026-11-08T01:00:00Z')).dispatched[0]!;
    expect(listScheduledSlots(store)).toHaveLength(1);
    expect(dailyDispatchUsage(store, '2026-11-08')).toBe(1);
    // A restart retries the acknowledgement, not the occurrence.
    markScheduledRunDispatched(
      store,
      { scheduledRunId: run.id, taskId: 'thread', runId: 'r1' },
      new Date('2026-11-08T01:00:01Z'),
    );
    markScheduledRunDispatched(
      store,
      { scheduledRunId: run.id, taskId: 'thread', runId: 'r2' },
      new Date('2026-11-08T01:00:05Z'),
    );
    expect(listScheduledSlots(store)).toHaveLength(1);
    expect(dailyDispatchUsage(store, '2026-11-08')).toBe(1);
    const again = chargeScheduledSlot(
      store,
      {
        scheduleId: run.scheduleId,
        scheduledFor: run.scheduledFor,
        timeZone: 'Asia/Shanghai',
      },
      new Date('2026-11-08T01:00:09Z'),
    );
    expect(again.charged).toBe(false);
    expect(again.limited).toBe(false);
    expect(listScheduledSlots(store)).toHaveLength(1);
  });

  it('stops dispatching once the daily slot allowance is spent', () => {
    const store = open();
    for (let index = 0; index < SCHEDULED_LIMITS.dailyDispatches; index += 1)
      chargeScheduledSlot(
        store,
        {
          scheduleId: 'filler',
          scheduledFor: new Date(Date.parse('2026-11-08T00:00:00Z') + index * 60_000).toISOString(),
          timeZone: 'Asia/Shanghai',
        },
        new Date('2026-11-08T00:00:00Z'),
      );
    expect(dailyDispatchUsage(store, '2026-11-08')).toBe(SCHEDULED_LIMITS.dailyDispatches);
    const task = create(store, daily());
    const ticked = tickScheduledTasks(store, new Date('2026-11-08T01:00:00Z'));
    expect(ticked.dispatched).toHaveLength(0);
    expect(ticked.missed).toHaveLength(1);
    expect(ticked.missed[0]!.errorCode).toBe('DAILY_LIMIT');
    // Hitting the cap does not silently consume another slot.
    expect(dailyDispatchUsage(store, '2026-11-08')).toBe(SCHEDULED_LIMITS.dailyDispatches);
    expect(readScheduledTask(store, task.id)!.state).toBe('ACTIVE');
  });

  it('keeps an acknowledged failure signature quiet, but alerts on a new one', () => {
    const store = open();
    const task = create(store, daily());
    const first = tickScheduledTasks(store, new Date('2026-11-08T01:00:00Z')).dispatched[0]!;
    settleFailed(store, first.id, 'MODEL_TIMEOUT', '2026-11-08T01:05:00Z');
    const unacked = pendingScheduledFailures(store);
    expect(unacked).toHaveLength(1);
    expect(unacked[0]!.state).toBe('UNACKED');
    expect(unacked[0]!.occurrences).toBe(1);
    expect(unacked[0]!.kind).toBe('FAILED');

    const acked = ackScheduledFailure(
      store,
      { id: unacked[0]!.id },
      new Date('2026-11-08T01:10:00Z'),
    );
    expect(acked.state).toBe('ACKED');
    expect(acked.acknowledgedAt).toBe('2026-11-08T01:10:00.000Z');
    expect(acked.acknowledgedBy).toBe('desktop-user');
    expect(pendingScheduledFailures(store)).toHaveLength(0);

    // Same signature again after the acknowledgement: counted, but silent.
    const second = tickScheduledTasks(store, new Date('2026-11-09T01:00:00Z')).dispatched[0]!;
    settleFailed(store, second.id, 'MODEL_TIMEOUT', '2026-11-09T01:05:00Z');
    const afterRepeat = listScheduledFailures(store, { includeAcked: true });
    expect(afterRepeat).toHaveLength(1);
    expect(afterRepeat[0]!.state).toBe('ACKED');
    expect(afterRepeat[0]!.occurrences).toBe(2);
    expect(pendingScheduledFailures(store)).toHaveLength(0);

    // A different signature is a different problem: it pages again.
    const third = tickScheduledTasks(store, new Date('2026-11-10T01:00:00Z')).dispatched[0]!;
    settleFailed(store, third.id, 'CONFIG_CHANGED', '2026-11-10T01:05:00Z');
    const alerts = pendingScheduledFailures(store, task.id);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.code).toBe('CONFIG_CHANGED');
    expect(listScheduledFailures(store, { includeAcked: true })).toHaveLength(2);
    // Three failures in a row pause the schedule; the ledger is why a person sees it.
    expect(readScheduledTask(store, task.id)!.state).toBe('PAUSED');
    expect(readScheduledTask(store, task.id)!.pauseReason).toBe('REPEATED_FAILURE');
    expect(tickScheduledTasks(store, new Date('2026-11-11T01:00:00Z')).dispatched).toHaveLength(0);
    const notified = store.events().filter((event) => event.type === 'ScheduledNotice');
    expect(notified.map((event) => event.payload)).toMatchObject([
      { scheduleId: task.id, runId: first.id, status: 'FAILED' },
      { scheduleId: task.id, runId: third.id, status: 'FAILED' },
    ]);
  });

  it('projects live scheduled notices in bounded pages and applies each schedule notification policy', () => {
    const store = open();
    const reader = new DesktopReadModel(store, {
      view: () => {
        throw new Error('No selected task');
      },
      preset: () => {
        throw new Error('No presets');
      },
    });
    const cursor = reader.read({}).eventCursor;
    const all = create(store, daily(), { notifyPolicy: 'ALL' });
    const failed = create(store, daily(), { notifyPolicy: 'FAILED_ONLY' });
    const important = create(store, daily(), { notifyPolicy: 'IMPORTANT' });
    const now = new Date('2026-11-08T00:06:00Z');
    const settle = (id: string, requestId: string, status: 'SUCCEEDED' | 'NOTIFIED') => {
      const run = runScheduledTaskNow(store, { id, requestId }, now);
      settleScheduledRun(store, { runId: run.id, status }, now);
      settleScheduledRun(store, { runId: run.id, status }, now);
    };
    settle(failed.id, 'silent-success', 'SUCCEEDED');
    settle(important.id, 'silent-success', 'SUCCEEDED');
    settle(important.id, 'reminder', 'NOTIFIED');
    for (let index = 0; index < 50; index++) settle(all.id, `outcome-${index}`, 'SUCCEEDED');
    expect(reader.read({}).scheduledNotices).toBeUndefined();
    const first = reader.read({ afterEvent: cursor });
    expect(first.scheduledNotices).toHaveLength(50);
    expect(first.scheduledNotices![0]).toMatchObject({
      status: 'NOTIFIED',
      scheduleId: important.id,
    });
    expect(first.hasMoreEvents).toBe(true);
    const second = reader.read({ afterEvent: first.eventCursor });
    expect(second.scheduledNotices).toMatchObject([{ status: 'SUCCEEDED', scheduleId: all.id }]);
    expect(second.hasMoreEvents).toBeUndefined();
    expect(reader.read({ afterEvent: second.eventCursor }).scheduledNotices).toBeUndefined();
  });

  it('treats an approval wait as blocked and refuses to catch up around it', () => {
    expect(
      scheduledRunOutcome({
        task: { status: 'READY', stopReason: null },
        run: { state: 'PAUSED', reason: 'WAITING_APPROVAL' },
      }),
    ).toEqual({ status: 'BLOCKED', code: 'WAITING_APPROVAL' });
    expect(
      scheduledRunOutcome({ task: { status: 'ACCEPTED', stopReason: null }, run: null }),
    ).toEqual({ status: 'SUCCEEDED', code: null });
    expect(
      scheduledRunOutcome({
        task: { status: 'READY', stopReason: 'NEEDS_INPUT' },
        run: null,
      }),
    ).toEqual({ status: 'BLOCKED', code: 'NEEDS_INPUT' });
    expect(
      scheduledRunOutcome({
        task: { status: 'READY', stopReason: 'BUDGET_EXHAUSTED' },
        run: { state: 'STOPPED', reason: 'BUDGET_EXHAUSTED' },
      }),
    ).toEqual({ status: 'FAILED', code: 'BUDGET_EXHAUSTED' });

    const store = open();
    const task = create(store, daily());
    const catchUp = tickScheduledTasks(store, new Date('2026-11-10T02:00:00Z')).dispatched[0]!;
    expect(catchUp.trigger).toBe('CATCH_UP');
    const settled = settleScheduledRun(
      store,
      {
        runId: catchUp.id,
        status: 'BLOCKED',
        errorCode: 'WAITING_APPROVAL',
        errorMessage: 'The run is parked on a person',
      },
      new Date('2026-11-10T02:05:00Z'),
    );
    expect(settled.run.status).toBe('BLOCKED');
    expect(settled.task!.state).toBe('PAUSED');
    expect(settled.task!.pauseReason).toBe('WAITING_APPROVAL');
    expect(settled.task!.nextAt).toBeNull();
    // The approval still belongs to the user: the scheduler writes no policy and
    // no decision, so a catch-up can never manufacture consent.
    expect(store.listRecords('approval-policy')).toHaveLength(0);
    expect(store.listRecords('approval-request')).toHaveLength(0);
    expect(pendingScheduledFailures(store, task.id)[0]!.kind).toBe('BLOCKED');
    const halted = tickScheduledTasks(store, new Date('2026-11-12T02:00:00Z'));
    expect(halted.dispatched).toHaveLength(0);
    expect(halted.missed).toHaveLength(0);
    expect(readScheduledTask(store, task.id)!.state).toBe('PAUSED');
  });

  it('keeps the local wall clock across a daylight-saving change', () => {
    const store = open();
    const newYork = 'America/New_York';
    const task = create(
      store,
      daily('09:00'),
      { timeZone: newYork },
      new Date('2026-03-06T00:00:00Z'),
    );
    // Friday 2026-03-06 09:00 EST, Saturday 09:00 EST, then Sunday 09:00 EDT.
    expect(task.nextAt).toBe('2026-03-06T14:00:00.000Z');
    const friday = tickScheduledTasks(store, new Date('2026-03-06T14:00:00Z'));
    expect(friday.dispatched).toHaveLength(1);
    expect(readScheduledTask(store, task.id)!.nextAt).toBe('2026-03-07T14:00:00.000Z');
    const saturday = tickScheduledTasks(store, new Date('2026-03-07T14:00:00Z'));
    expect(saturday.dispatched).toHaveLength(1);
    const sunday = readScheduledTask(store, task.id)!.nextAt!;
    expect(sunday).toBe('2026-03-08T13:00:00.000Z');
    expect(localParts(Date.parse(sunday), newYork)).toMatchObject({ hour: 9, minute: 0 });
    const after = tickScheduledTasks(store, new Date('2026-03-08T13:00:00Z'));
    expect(after.dispatched).toHaveLength(1);
    expect(readScheduledTask(store, task.id)!.nextAt).toBe('2026-03-09T13:00:00.000Z');
  });

  it('serves the ledger and the catch-up event through the kernel facade', () => {
    const directory = mkdtempSync(join(tmpdir(), 'horae-scheduled-product-'));
    const store = new Store(directory);
    opened.add({ store, directory });
    const artifacts = new ArtifactStore(directory);
    const ownerId = randomUUID();
    const epoch = store.claimOwner(ownerId, Date.now(), 60_000);
    const engine = new Engine(store, artifacts, { id: ownerId, epoch });
    create(store, daily());

    const ticked = engine.scheduledTick({ now: '2026-11-10T02:00:00.000Z' }) as {
      dispatched: Array<{ id: string }>;
    };
    expect(ticked.dispatched).toHaveLength(1);
    const dispatchedEvent = store.events().find((event) => event.type === 'ScheduledDispatched');
    expect(dispatchedEvent?.payload).toMatchObject({ trigger: 'CATCH_UP', missedCount: 3 });

    engine.scheduledRunSettle({
      scheduledRunId: ticked.dispatched[0]!.id,
      status: 'FAILED',
      errorCode: 'MODEL_TIMEOUT',
      errorMessage: 'timeout',
    });
    const alerts = engine.scheduledFailures({}) as { items: ScheduledFailure[] };
    expect(alerts.items).toHaveLength(1);
    expect(alerts.items[0]!.state).toBe('UNACKED');
    const acknowledged = engine.scheduledFailureAck({ id: alerts.items[0]!.id });
    expect(acknowledged.state).toBe('ACKED');
    expect(engine.scheduledFailures({})).toEqual({
      items: [],
      recoveryIssues: [],
      recoveryIssueCount: 0,
    });
    expect(store.events().some((event) => event.type === 'ScheduledFailureAcknowledged')).toBe(
      true,
    );
  });

  it('skips a local time that the clock never shows, without stalling the schedule', () => {
    const store = open();
    const newYork = 'America/New_York';
    const task = create(
      store,
      daily('02:30'),
      { timeZone: newYork },
      new Date('2026-03-07T00:00:00Z'),
    );
    expect(task.nextAt).toBe('2026-03-07T07:30:00.000Z');
    const saturday = tickScheduledTasks(store, new Date('2026-03-07T07:30:00Z'));
    expect(saturday.dispatched).toHaveLength(1);
    // 2026-03-08 02:30 does not exist in New York; the next real occurrence is Monday.
    expect(readScheduledTask(store, task.id)!.nextAt).toBe('2026-03-09T06:30:00.000Z');
    expect(localParts(Date.parse('2026-03-09T06:30:00Z'), newYork)).toMatchObject({
      hour: 2,
      minute: 30,
    });
  });
});
