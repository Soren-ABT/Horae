import type { ForkUserTaskInput } from '../../../../packages/contracts/src/task-branch.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import type { DesktopForkResult } from '../shared/types.js';

export type ForkConversation = (
  input: ForkUserTaskInput,
  shouldOpen: () => boolean,
) => Promise<DesktopForkResult>;
export interface BranchWorkspaceNavigation {
  forkConversation: ForkConversation;
  openBranch: (taskId: string) => void;
}

export function newForkRequest(
  task: UserTaskView,
  throughSequence: number,
  budgetLimit: number,
  title: string,
): ForkUserTaskInput {
  return {
    requestId: crypto.randomUUID(),
    forkTaskId: crypto.randomUUID(),
    taskId: task.view.task.id,
    expectedRevision: task.view.task.revision,
    throughSequence,
    budgetLimit,
    title,
  };
}

export function forkRefusal(code: Extract<DesktopForkResult, { outcome: 'REJECTED' }>['code']) {
  if (code === 'FORK_HISTORY_LIMIT') return '公开记录超出分支容量，请选择更早的消息。';
  return code === 'VERSION_CONFLICT'
    ? '原会话已更新，请从当前消息重新选择分叉位置。'
    : '这条消息已经无法作为分叉位置，请选择另一条公开消息。';
}
