import type { Task, Operation } from '../../contracts/src/index.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import type {
  UserTaskState,
  UserRunRecord,
  UserTurnRecord,
  UserToolRequest,
  UserToolNextResult,
  UserProjectGrant,
  UserWorkspace,
  WorkspaceLogToolResult,
  ExecutionRequestErrorResultSchema,
  UserToolNextInputSchema,
  UserToolRecoverInputSchema,
} from '../../contracts/src/user-task.js';
import type { ProjectSnapshotSummary, ProjectManifest } from '../../contracts/src/project.js';
import type { ResearchBinding } from '../../contracts/src/research-tool.js';
import type { ExecutionJob } from '../../contracts/src/user-execution.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import type { ExecutionAuthority } from './execution-state.js';
import type { KnowledgeAuthority } from './knowledge-state.js';
import type { ClusterAuthority } from './cluster-state.js';
import type { ReasoningAuthority } from './reasoning-state.js';
import type { SubagentAuthority } from './subagent-state.js';
import type { ApprovalAuthority } from './approval-state.js';
import type { ApprovalDescriptor } from '../../contracts/src/approval.js';
import type { PermissionAuthority } from './permission-state.js';
import type { BrowserGrantAuthority } from './browser-state.js';
import type { SandboxAction } from './sandbox-policy.js';
import type { ToolRuleRecordKind } from './tool-rule-state.js';

/** The original actor transaction owns all calls; these are the only direct record capabilities. */
export interface ToolAdmissionRecords {
  getRecord<T>(
    kind:
      | 'user-tool-request'
      | 'cluster-tool-scope'
      | 'subagent-child'
      | 'user-tool-budget'
      | 'task-plan'
      | 'user-state'
      | 'user-turn'
      | 'operation'
      | 'network-grant'
      | 'web-search-profile'
      | 'managed-mcp-server'
      | 'managed-mcp-grant'
      | ToolRuleRecordKind,
    id: string,
  ): T | undefined;
  recordsInState<T>(kind: 'user-tool-request', state: 'DISPATCHED'): T[];
  listTaskRecords<T>(kind: 'managed-mcp-grant', taskId: string, limit: number): T[];
  putRecord(
    kind: 'user-tool-request' | 'user-tool-budget' | 'user-run',
    id: string,
    value: unknown,
  ): void;
  appendEvent(event: { taskId: string | null; type: string; payload: unknown }): number;
  transaction<T>(job: () => T): T;
}
export type ToolArtifacts = Pick<ArtifactStore, 'read' | 'put' | 'directory'>;
export type ToolAdmissionInput =
  | ReturnType<typeof UserToolNextInputSchema.parse>
  | ReturnType<typeof UserToolRecoverInputSchema.parse>;
export interface ToolAdmissionHost {
  task(id: string): Task;
  userState(id: string): UserTaskState;
  userRun(id: string, taskId: string): UserRunRecord;
  userTurns(id: string): UserTurnRecord[];
  toolRequests(id: string, selection?: 'pending'): UserToolRequest[];
  priorSuccessfulEdits(
    request: UserToolRequest,
    targets: readonly import('./task-read-ledger.js').EditTarget[],
  ): Iterable<UserToolRequest>;
  scopedKnowledgePending(id: string): UserToolRequest[];
  operations(id: string): Operation[];
  op(taskId: string, operationId: string): Operation;
  view(id: string): TaskView;
  fence(task: Task, input: { ownerEpoch: number; expectedRevision?: number }): void;
  save(task: Task, type: string, detail: unknown): void;
  subagentCurrent(taskId: string): boolean;
  pendingArchitectureSwitch(taskId: string): boolean;
  workDeadlineExpired(task: Task): boolean;
  expireWorkDeadline(task: Task): void;
  costBoundViolated(taskId: string): boolean;
  runtimeCurrent(origin: UserToolRequest['originRuntime'], taskId: string): boolean;
  inspectionAllowed(taskId: string): boolean;
  projectGrant(taskId: string): UserProjectGrant | null;
  workspace(taskId: string): UserWorkspace | null;
  workspaceSnapshot(
    hash: string,
  ): ReturnType<typeof import('../../workspaces/src/index.js').loadWorkspaceSnapshot>;
  workspaceAccount(taskId: string, used: number, reserved: number): void;
  projectSummary(snapshotId: string): ProjectSnapshotSummary;
  projectManifest(summary: ProjectSnapshotSummary): ProjectManifest;
  refreshWorkspaceFromDisk(task: Task): void;
  researchBinding(taskId: string): ResearchBinding | undefined;
  researchCheckScanReservation(task: Task): number;
  logSource(task: Task, request: UserToolRequest): ExecutionJob | null;
  workspaceObservation(
    request: UserToolRequest,
    raw: unknown,
  ):
    | import('../../contracts/src/workspace.js').WorkspaceToolResult
    | import('../../contracts/src/user-execution.js').ExecutionToolResult
    | WorkspaceLogToolResult
    | ReturnType<typeof ExecutionRequestErrorResultSchema.parse>;
  loadProjectInstructions(
    input: Parameters<typeof import('./project-instructions.js').loadProjectInstructions>[1],
  ): ReturnType<typeof import('./project-instructions.js').loadProjectInstructions>;
  localToolResult(
    task: Task,
    request: UserToolRequest,
    result: WorkspaceLogToolResult | ReturnType<typeof ExecutionRequestErrorResultSchema.parse>,
  ): void;
  releaseObjectTool(task: Task, request: UserToolRequest, recover: boolean): UserToolNextResult;
  releaseResearchTool(task: Task, request: UserToolRequest, recover: boolean): UserToolNextResult;
  stopUserRun(task: Task, reason: string, cancelAdmitted: boolean): void;
  rootEffect(
    task: Task,
    descriptor: ApprovalDescriptor,
    action: SandboxAction,
  ):
    | { status: 'ALLOW'; bypassed: boolean }
    | { status: 'WAIT'; approvalId: string }
    | { status: 'DENY'; code: string; feedback?: string };
  pauseForApproval(
    task: Task,
    request: UserToolRequest,
    run: UserRunRecord,
    approvalId: string,
  ): void;
  executions(): Pick<
    ExecutionAuthority,
    'pending' | 'grant' | 'budget' | 'create' | 'log' | 'stop'
  >;
  knowledge(): Pick<
    KnowledgeAuthority,
    | 'grant'
    | 'authorizedBindings'
    | 'bindingAuthorized'
    | 'validateBinding'
    | 'resolveTaskBinding'
    | 'bounds'
  >;
  clusters(): Pick<ClusterAuthority, 'toolCurrent' | 'turn'>;
  reasonings(): Pick<ReasoningAuthority, 'validate' | 'canObserve'>;
  subagents(): Pick<SubagentAuthority, 'start'>;
  approvals(): Pick<ApprovalAuthority, 'guard' | 'markReleased'>;
  permission(): Pick<PermissionAuthority, 'get' | 'context'>;
  browserGrants(): Pick<BrowserGrantAuthority, 'origins' | 'allow'>;
}

export interface ToolReleaseContext {
  task: Task;
  request: UserToolRequest;
  recover: boolean;
  run: UserRunRecord | null;
  none(): UserToolNextResult;
}
