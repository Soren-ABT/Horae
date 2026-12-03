import { findTaskRun } from './task-run-record.js';
import type { Store } from '../../storage/src/index.js';
import type { Task } from '../../contracts/src/index.js';
import type { SubagentRecord } from '../../contracts/src/subagent.js';
import type { UserTaskState } from '../../contracts/src/user-task.js';

/** A child has no independent authority after its parent scope or deadline closes. */
export function subagentCurrent(store: Store, childTaskId: string): boolean {
  const link = store.getRecord<{ subagentId: string }>('subagent-child', childTaskId);
  if (!link) return true;
  const record = store.getRecord<SubagentRecord>('subagent', link.subagentId);
  if (!record || record.state !== 'RUNNING') return false;
  const parent = store.getRecord<Task>('task', record.taskId);
  const state = store.getRecord<UserTaskState>('user-state', record.taskId);
  const run = findTaskRun(store, record.taskId, record.parentRunId);
  return (
    !!parent &&
    !['CANCELLED', 'ACCEPTED', 'BLOCKED'].includes(parent.status) &&
    parent.inputVersion === record.inputVersion &&
    parent.contractVersion === record.contractVersion &&
    parent.authorizationVersion === record.authorizationVersion &&
    state?.runId === record.parentRunId &&
    (run?.state === 'ACTIVE' || (run?.state === 'STOPPED' && run.reason === 'STEP_LIMIT')) &&
    Date.parse(record.deadline) > Date.now()
  );
}
