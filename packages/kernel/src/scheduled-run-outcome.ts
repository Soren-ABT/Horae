import type {
  ScheduledRun,
  ScheduledRunStatus,
  ScheduledTask,
} from '../../contracts/src/scheduled-task.js';

export interface ScheduledRunOutcomeView {
  task: { status: string; stopReason: string | null };
  run: { state: string; reason: string | null } | null;
}

export function canDispatchScheduledRun(task: ScheduledTask, run: ScheduledRun): boolean {
  if (task.state === 'DELETED' || task.pauseReason === 'WAITING_APPROVAL') return false;
  if (run.retryOf) return true;
  // Exhausting the recurrence consumes its last slot before the coordinator sees it.
  return task.state !== 'COMPLETED' || run.trigger !== 'MANUAL';
}

/** Delivery completion is separate from review acceptance; approval waits remain blocked. */
export function scheduledRunOutcome(view: ScheduledRunOutcomeView): {
  status: ScheduledRunStatus;
  code: string | null;
} {
  if (view.task.status === 'ACCEPTED') return { status: 'SUCCEEDED', code: null };
  if (view.task.status === 'CANCELLED') return { status: 'CANCELLED', code: 'USER_CANCELLED' };
  if (view.run?.reason === 'SCHEDULED_TIMEOUT')
    return { status: 'FAILED', code: 'SCHEDULED_TIMEOUT' };
  if (view.task.stopReason === 'NEEDS_INPUT') return { status: 'BLOCKED', code: 'NEEDS_INPUT' };
  if (
    view.run?.state === 'PAUSED' &&
    (view.run.reason === 'WAITING_APPROVAL' || view.run.reason === 'APPROVAL_REQUIRED')
  )
    return { status: 'BLOCKED', code: 'WAITING_APPROVAL' };
  if (
    view.task.status === 'READY' &&
    view.task.stopReason === null &&
    view.run?.state === 'STOPPED' &&
    view.run.reason === 'DELIVERED'
  )
    return { status: 'SUCCEEDED', code: null };
  return { status: 'FAILED', code: view.task.stopReason ?? 'RUN_INCOMPLETE' };
}
