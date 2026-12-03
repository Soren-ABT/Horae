import { findTaskRun, requireTaskRun } from './task-run-record.js';
import { HoraeError, type Task } from '../../contracts/src/index.js';
import type { OrchestrationFence } from '../../contracts/src/idle-ticket.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import type { UserRunRecord, UserTaskState } from '../../contracts/src/user-task.js';
import type { Store } from '../../storage/src/index.js';

export interface OrchestrationRun {
  view: TaskView;
  runId: string;
}

export interface OrchestrationTasks {
  userStart(input: unknown): TaskView;
  userPause(input: unknown): TaskView;
  userResume(input: unknown): TaskView;
  view(taskId: string): TaskView;
}

export function readOrchestrationSession(store: Store, taskId: string) {
  const task = store.getRecord<Task>('task', taskId);
  const state = store.getRecord<UserTaskState>('user-state', taskId);
  if (!task || !state) throw new HoraeError('SESSION_NOT_FOUND', 'Session is unavailable');
  const run = state.runId ? requireTaskRun(store, taskId, state.runId) : null;
  const fence: OrchestrationFence = {
    inputVersion: task.inputVersion,
    contractVersion: task.contractVersion,
    authorizationVersion: task.authorizationVersion,
    ownerEpoch: task.ownerEpoch,
    runId: state.runId,
  };
  return { task, run, fence };
}

export function pauseForRestart(
  store: Store,
  tasks: Pick<OrchestrationTasks, 'userPause'>,
  task: Task,
  run: UserRunRecord | null,
  resumeAfterRestart: boolean,
): void {
  if (run?.state !== 'ACTIVE' || ['ACCEPTED', 'CANCELLED'].includes(task.status)) return;
  tasks.userPause({ taskId: task.id, expectedRevision: task.revision });
  const paused = findTaskRun(store, task.id, run.id);
  if (paused?.state === 'PAUSED' && resumeAfterRestart)
    store.putRecord('user-run', run.id, { ...paused, reason: 'PROCESS_RESTART' });
}
