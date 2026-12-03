import type { UserRunRecord } from '../../contracts/src/user-task.js';
import { HoraeError } from '../../contracts/src/index.js';
import type { Store } from '../../storage/src/index.js';

export function settledUserRunOutcome(run: UserRunRecord) {
  if (run.state !== 'STOPPED') return null;
  switch (run.reason) {
    case 'DELIVERED':
    case 'NEEDS_INPUT':
      return run.reason;
    case 'USER_CANCELLED':
    case 'USER_INTERRUPTED':
    case 'USER_INPUT_INTERRUPT':
    case 'INPUT_QUEUED':
    case 'INPUT_SUPERSEDED':
      return 'CANCELLED';
    default:
      return null;
  }
}

export function findTaskRun(store: Pick<Store, 'getRecord'>, taskId: string, runId: string) {
  const run = store.getRecord<UserRunRecord>('user-run', runId);
  return run?.id === runId && run.taskId === taskId ? run : undefined;
}

export function requireTaskRun(store: Pick<Store, 'getRecord'>, taskId: string, runId: string) {
  const run = findTaskRun(store, taskId, runId);
  if (!run) throw new HoraeError('RUN_NOT_FOUND', 'No user run exists for this task');
  return run;
}
