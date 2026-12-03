import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createScheduledTask,
  listScheduledRuns,
  markScheduledRunDispatched,
  markScheduledRunRunning,
  pendingScheduledFailures,
  readScheduledTask,
  scheduledRunOutcome,
  settleScheduledRun,
  tickScheduledTasks,
} from '../packages/kernel/src/scheduled-task-state.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  vi.useRealTimers();
  fixtures.splice(0).forEach((fixture) => fixture.close());
});

describe('scheduled delivery outcomes', () => {
  it('counts three real chat deliveries as success without false failure alerts or auto-pause', () => {
    const f = branchFixture();
    fixtures.push(f);
    const schedule = createScheduledTask(
      f.store,
      {
        title: 'Deliver a daily answer',
        instruction: 'Summarize the supplied facts.',
        recurrence: { kind: 'daily', time: '09:00' },
        timeZone: 'UTC',
        template: {
          mode: 'general',
          permissionProfile: 'RESTRICTED',
          maxStepsPerRun: 8,
          timeoutMs: 900_000,
        },
        capabilityHash: 'b'.repeat(64),
        notifyPolicy: 'IMPORTANT',
        newConversationPerRun: false,
        runOnDevice: true,
        intensity: 'MEDIUM',
        maxRuns: null,
        origin: {},
      },
      new Date('2026-11-08T00:00:00Z'),
    );
    const identities: string[] = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    for (const day of ['08', '09', '10']) {
      const now = new Date(`2026-11-${day}T09:00:00Z`);
      vi.setSystemTime(now);
      const scheduled = tickScheduledTasks(f.store, now).dispatched[0]!;
      expect(scheduled).toBeDefined();
      identities.push(scheduled.id);
      f.start();
      const runId = f.current().run!.id;
      markScheduledRunDispatched(
        f.store,
        { scheduledRunId: scheduled.id, taskId: f.taskId, runId },
        now,
      );
      markScheduledRunRunning(
        f.store,
        { scheduledRunId: scheduled.id, taskId: f.taskId, runId },
        now,
      );
      f.settle(f.issue(), proposal('candidate', `Delivered report ${day}`));
      const current = f.current();
      expect(current.view.task).toMatchObject({ status: 'READY', stopReason: null });
      expect(current.run).toMatchObject({ id: runId, state: 'STOPPED', reason: 'DELIVERED' });
      const outcome = scheduledRunOutcome({ task: current.view.task, run: current.run });
      expect(outcome).toEqual({ status: 'SUCCEEDED', code: null });
      f.store.transaction(() => {
        settleScheduledRun(
          f.store,
          { runId: scheduled.id, status: outcome.status, errorCode: outcome.code },
          now,
        );
        // Retrying the same settlement must not count a second delivery.
        settleScheduledRun(
          f.store,
          { runId: scheduled.id, status: outcome.status, errorCode: outcome.code },
          now,
        );
      });
    }
    expect(readScheduledTask(f.store, schedule.id)).toMatchObject({
      state: 'ACTIVE',
      runCount: 3,
      failureStreak: 0,
      lastStatus: 'SUCCEEDED',
    });
    expect(pendingScheduledFailures(f.store, schedule.id)).toEqual([]);
    const runs = listScheduledRuns(f.store, schedule.id);
    expect(runs).toHaveLength(3);
    expect(new Set(runs.map((run) => run.id))).toEqual(new Set(identities));
    expect(runs.every((run) => run.status === 'SUCCEEDED')).toBe(true);
  });

  it.each([
    ['READY', null, 'ACTIVE', 'DELIVERED', 'FAILED', 'RUN_INCOMPLETE'],
    ['READY', null, 'PAUSING', 'DELIVERED', 'FAILED', 'RUN_INCOMPLETE'],
    ['READY', null, 'PAUSED', 'DELIVERED', 'FAILED', 'RUN_INCOMPLETE'],
    ['READY', null, 'STOPPED', 'STEP_LIMIT', 'FAILED', 'RUN_INCOMPLETE'],
    ['READY', 'NEEDS_INPUT', 'STOPPED', 'DELIVERED', 'BLOCKED', 'NEEDS_INPUT'],
    ['READY', 'BUDGET_EXHAUSTED', 'STOPPED', 'DELIVERED', 'FAILED', 'BUDGET_EXHAUSTED'],
    ['READY', null, 'PAUSED', 'WAITING_APPROVAL', 'BLOCKED', 'WAITING_APPROVAL'],
    ['READY', null, 'PAUSED', 'APPROVAL_REQUIRED', 'BLOCKED', 'WAITING_APPROVAL'],
    ['CANCELLED', null, 'STOPPED', 'DELIVERED', 'CANCELLED', 'USER_CANCELLED'],
  ])('retains the %s/%s/%s/%s boundary', (status, stopReason, state, reason, expected, code) => {
    expect(
      scheduledRunOutcome({
        task: { status: status!, stopReason: stopReason ?? null },
        run: { state: state!, reason: reason ?? null },
      }),
    ).toEqual({ status: expected, code });
  });
});
