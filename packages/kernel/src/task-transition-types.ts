import type { Task, Operation, EvidenceReceipt } from '../../contracts/src/index.js';
import type { UserProjectGrant, UserWorkspace } from '../../contracts/src/user-task.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import type { ExecutionAuthority } from './execution-state.js';
import type { ClusterAuthority } from './cluster-state.js';
/** Caller owns the transaction, owner fence and command receipt; domains own these transitions. */
export interface TaskTransitionPort {
  fail(code: string, message: string): never;
  save(task: Task, type: string, detail: unknown): void;
  task(taskId: string): Task;
  executions(): Pick<ExecutionAuthority, 'stop' | 'authorize'>;
  stopUserRun(task: Task, reason: string, cancelAdmitted: boolean): void;
  operations(taskId: string): Operation[];
  fence(task: Task, payload: { ownerEpoch: number; expectedRevision?: number }): void;
  active(task: Task): void;
  invalidateTools(taskId: string, reason: string): void;
  syncKnowledgeAuthorization(task: Task): void;
  projectGrant(taskId: string): UserProjectGrant | null;
  workspace(taskId: string): UserWorkspace | null;
  clusters(): Pick<ClusterAuthority, 'controlTree'>;
  memoryMaintenanceCurrent(task: Task, jobId: unknown): boolean;
  costBoundViolated(taskId: string): boolean;
  view(taskId: string): TaskView;
  op(taskId: string, operationId: string): Operation;
  evidence(taskId: string): EvidenceReceipt[];
}
