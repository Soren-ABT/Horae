import type { Task } from '../../../../packages/contracts/src/index.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';

/**
 * A read retires when the task's authority or owner epoch changes; ordinary
 * revisions, input edits and contract edits only refresh it.
 */
export function workspaceTaskReadKey(
  task: Pick<Task, 'id' | 'authorizationVersion' | 'ownerEpoch'>,
): string {
  return JSON.stringify([task.id, task.authorizationVersion, task.ownerEpoch]);
}

/** Read scopes follow the full task authority plus the candidate identity. */
export function workspaceCandidateReadKey(task: Pick<UserTaskView, 'view' | 'state'>): string {
  return JSON.stringify([
    workspaceTaskReadKey(task.view.task),
    task.state.candidate?.turnId ?? null,
    task.state.candidate?.artifactHash ?? null,
  ]);
}

/** Dock tabs and panels persist across grants and revisions; only the task or candidate changes them. */
export function workspaceDockKey(task: Pick<UserTaskView, 'view' | 'state'>): string {
  return JSON.stringify([
    task.view.task.id,
    task.state.candidate?.turnId ?? null,
    task.state.candidate?.artifactHash ?? null,
  ]);
}
