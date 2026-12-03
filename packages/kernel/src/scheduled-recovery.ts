import { findTaskRun } from './task-run-record.js';
import type { Task } from '../../contracts/src/index.js';
import { ScheduledRunSchema, type ScheduledRun } from '../../contracts/src/scheduled-task.js';
import type { UserTaskState } from '../../contracts/src/user-task.js';
import type { Store } from '../../storage/src/index.js';
import { SCHEDULED_RUN_KIND, quarantinedSchedules } from './scheduled-records.js';
import { scheduledRunOutcome } from './scheduled-run-outcome.js';
import { settleScheduledRun, type SettleScheduledRunInput } from './scheduled-task-state.js';

type ExpireScheduledRun = (task: Task, runId: string) => boolean;

export function expiredScheduledRun(store: Store, taskId: string, now = Date.now()): string | null {
  const runId = store.getRecord<UserTaskState>('user-state', taskId)?.runId;
  const run = runId ? findTaskRun(store, taskId, runId) : undefined;
  if (!run?.scheduledDeadline || (run.state !== 'ACTIVE' && run.state !== 'PAUSING')) return null;
  return Date.parse(run.scheduledDeadline.at) <= now ? run.id : null;
}

function reconcileRunning(
  store: Store,
  run: ScheduledRun,
  now: Date,
  expire?: ExpireScheduledRun,
): SettleScheduledRunInput | null {
  const task = run.taskId ? store.getRecord<Task>('task', run.taskId) : undefined;
  if (!task) return { runId: run.id, status: 'FAILED', errorCode: 'TASK_MISSING' };
  const execution = run.runId ? findTaskRun(store, task.id, run.runId) : undefined;
  if (!execution) return { runId: run.id, status: 'FAILED', errorCode: 'RUN_MISSING' };
  const current = store.getRecord<UserTaskState>('user-state', task.id)?.runId === execution.id;
  const closed = current && (task.status === 'CANCELLED' || task.status === 'ACCEPTED');
  if (!closed && (execution.state === 'ACTIVE' || execution.state === 'PAUSING')) {
    if (!current) return { runId: run.id, status: 'FAILED', errorCode: 'RUN_SUPERSEDED' };
    if (
      execution.scheduledDeadline?.scheduledRunId === run.id &&
      expiredScheduledRun(store, task.id, now.getTime()) &&
      expire?.(task, execution.id)
    )
      return { runId: run.id, status: 'FAILED', errorCode: 'SCHEDULED_TIMEOUT' };
    return null;
  }
  const outcome = scheduledRunOutcome({
    task: current
      ? task
      : {
          status: 'READY',
          stopReason: execution.reason === 'PROCESS_RESTART' ? execution.reason : null,
        },
    run: execution,
  });
  return { runId: run.id, status: outcome.status, errorCode: outcome.code };
}

/** Recover durable outcomes and expire the exact live authorization when its deadline passes. */
export function reconcileScheduledRuns(
  store: Store,
  now: Date,
  expire?: ExpireScheduledRun,
  staleMs = 600_000,
) {
  const reconciled: ScheduledRun[] = [];
  const quarantine = quarantinedSchedules(store);
  if (quarantine.unknownOwner) return reconciled;
  for (const value of store.listRecords<unknown>(SCHEDULED_RUN_KIND)) {
    const parsed = ScheduledRunSchema.safeParse(value);
    if (!parsed.success) continue;
    const run = parsed.data;
    if (quarantine.ids.has(run.scheduleId)) continue;
    if (run.status === 'RUNNING') {
      const outcome = reconcileRunning(store, run, now, expire);
      if (outcome) reconciled.push(settleScheduledRun(store, outcome, now).run);
      continue;
    }
    if (run.status !== 'DISPATCHED') continue;
    const claimed = run.claimedAt ? Date.parse(run.claimedAt) : Date.parse(run.updatedAt);
    if (now.getTime() - claimed < staleMs) continue;
    reconciled.push(
      settleScheduledRun(
        store,
        {
          runId: run.id,
          status: 'FAILED',
          errorCode: 'INTERRUPTED',
          errorMessage: 'The dispatch never acknowledged',
        },
        now,
      ).run,
    );
  }
  for (const run of reconciled)
    store.appendEvent({
      taskId: null,
      type: 'ScheduledRunFinished',
      payload: { scheduleId: run.scheduleId, runId: run.id, status: run.status },
    });
  return reconciled;
}
