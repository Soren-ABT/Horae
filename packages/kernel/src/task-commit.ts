import type { Task } from '../../contracts/src/index.js';

interface TaskCommitStore {
  putRecord(kind: string, id: string, value: unknown): void;
  appendEvent(event: { taskId: string; type: string; payload: unknown }): number;
}
export interface TaskCommitPorts {
  subagents(task: Task): void;
  context(task: Task): void;
  authorizationChanged(task: Task, type: string): void;
  cluster(task: Task): void;
  reasoning(task: Task): void;
  cancelledInbox(task: Task): void;
  collaboration(task: Task): void;
  runtime(task: Task, sequence: number): void;
  evaluation(taskId: string): void;
}

/** Synchronous, ordered work inside the caller's transaction. Observers may fail the whole command. */
export function commitTask(
  store: TaskCommitStore,
  ports: TaskCommitPorts,
  task: Task,
  type: string,
  detail: unknown,
): void {
  ports.subagents(task);
  ports.context(task);
  if (
    [
      'UserWorkspaceEnabled',
      'UserWorkspaceRevoked',
      'UserExecutionEnabled',
      'UserExecutionRevoked',
      'UserKnowledgeBound',
      'UserKnowledgeRevoked',
      'UserAttachmentsActivated',
      'UserAttachmentRevoked',
    ].includes(type)
  )
    ports.authorizationChanged(task, type);
  ports.cluster(task);
  ports.reasoning(task);
  if (task.status === 'CANCELLED') ports.cancelledInbox(task);
  ports.collaboration(task);
  task.revision++;
  task.updatedAt = new Date().toISOString();
  store.putRecord('task', task.id, task);
  const sequence = store.appendEvent({
    taskId: task.id,
    type,
    payload: {
      revision: task.revision,
      contractVersion: task.contractVersion,
      inputVersion: task.inputVersion,
      ownerEpoch: task.ownerEpoch,
      authorizationVersion: task.authorizationVersion,
      detail,
    },
  });
  ports.runtime(task, sequence);
  ports.evaluation(task.id);
}
