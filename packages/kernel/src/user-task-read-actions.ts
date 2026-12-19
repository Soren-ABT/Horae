import type { Task } from '../../contracts/src/index.js';
import type { UserTaskView } from '../../contracts/src/user-task.js';

export interface UserReadActionFacts {
  task: Task;
  run: UserTaskView['run'];
  unknown: boolean;
  overBudget: boolean;
  bounded: boolean;
  canMigrate: boolean;
  pendingExecution: boolean;
  pendingTools: boolean;
  pendingReserved: boolean;
  recoveryRequired: boolean;
  candidate: boolean;
  projectActive: boolean;
}
export interface UserReadActionGates {
  reasoningBlocked(): boolean;
  automaticReasoningPending(): boolean;
  inboxPending(): boolean;
  workspaceState(): NonNullable<UserTaskView['workspace']>['state'] | undefined;
  knowledgeActive(): boolean;
}

/** A read projection only. Lazy gates preserve terminal-task short circuit and corruption visibility. */
export function userReadActions(
  facts: UserReadActionFacts,
  gates: UserReadActionGates,
): UserTaskView['allowedActions'] {
  const {
    task,
    run,
    unknown,
    overBudget,
    bounded,
    canMigrate,
    pendingExecution,
    pendingTools,
    pendingReserved,
  } = facts;
  const closed = ['ACCEPTED', 'CANCELLED'].includes(task.status);
  return {
    configureCluster:
      !closed &&
      !overBudget &&
      !unknown &&
      !pendingExecution &&
      !pendingReserved &&
      !pendingTools &&
      (!run || (run.state !== 'ACTIVE' && run.state !== 'PAUSING')),
    migrate: canMigrate,
    append: task.status !== 'CANCELLED',
    start:
      !closed &&
      !gates.reasoningBlocked() &&
      !gates.automaticReasoningPending() &&
      !gates.inboxPending() &&
      !unknown &&
      !bounded &&
      !pendingExecution &&
      (!run || run.state === 'STOPPED'),
    pause:
      run?.state === 'ACTIVE' ||
      (run?.state === 'STOPPED' && run.reason === 'STEP_LIMIT' && pendingTools),
    resume:
      !closed &&
      !unknown &&
      !pendingExecution &&
      !overBudget &&
      (!bounded || pendingReserved || pendingTools) &&
      run?.state === 'PAUSED',
    review: false,
    reconcile: pendingExecution || unknown || facts.recoveryRequired,
    bindProject: task.status !== 'CANCELLED',
    revokeProject: task.status !== 'CANCELLED' && facts.projectActive,
    bindKnowledge: !closed,
    revokeKnowledge: !closed && gates.knowledgeActive(),
    enableWorkspace: !closed && facts.projectActive && gates.workspaceState() !== 'ACTIVE',
    revokeWorkspace: !closed && gates.workspaceState() === 'ACTIVE',
    reviewWorkspace:
      !closed &&
      !unknown &&
      !pendingTools &&
      !pendingExecution &&
      gates.workspaceState() === 'ACTIVE' &&
      (!run || ['PAUSED', 'STOPPED'].includes(run.state)),
  };
}
