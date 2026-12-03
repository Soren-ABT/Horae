import type { Task, Operation, Command, ModelExecutionRecord } from '../../contracts/src/index.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import type {
  UserTurnRecord,
  UserRunRecord,
  UserTaskState,
  UserTaskRoot,
  UserToolRequest,
} from '../../contracts/src/user-task.js';
import type { ConnectionRecord } from '../../contracts/src/connections.js';
import type { RealModelBinding } from '../../contracts/src/model-execution.js';
import type { CollaborationSlot } from '../../contracts/src/collaboration.js';
import type { ClusterAuthority } from './cluster-state.js';
import type { ModelResultFacts } from './user-result-types.js';
export interface ModelPrepared {
  view: TaskView;
  execution: ModelExecutionRecord | null;
}
export interface ModelReleased {
  released: boolean;
  view: TaskView;
  execution: ModelExecutionRecord;
}
interface ModelAuthorityPort {
  modelTransaction<T>(
    kind: string,
    raw: { id: string },
    action: () => T,
    replay?: (value: T) => T,
  ): T;
  task(id: string): Task;
  fence(task: Task, input: { ownerEpoch: number; expectedRevision?: number }): void;
  fail(code: string, message: string): never;
  modelGet(raw: unknown): ModelExecutionRecord | null;
  view(id: string): TaskView;
  apply(command: Command, modelAuthority?: boolean): void;
  userState(id: string): UserTaskState;
  userRun(id: string, taskId: string): UserRunRecord;
}
export interface ModelPreparationPort extends ModelAuthorityPort {
  ownerEpoch: number;
  active(task: Task): void;
  userTurns(id: string): UserTurnRecord[];
  collaborationSlot(task: Task, turn?: UserTurnRecord): CollaborationSlot;
  userRoot(id: string): UserTaskRoot;
  modelConnection(binding: RealModelBinding): ConnectionRecord;
}
export interface ModelResultPort extends ModelAuthorityPort {
  expireScheduled(taskId: string): boolean;
  applyUserResult(taskId: string, operationId: string, facts: ModelResultFacts): void;
  clusters(): Pick<ClusterAuthority, 'turn'>;
  operations(taskId: string): Operation[];
  costBoundViolated(taskId: string): boolean;
  save(task: Task, type: string, detail: unknown): void;
  toolRequests(taskId: string): UserToolRequest[];
}
