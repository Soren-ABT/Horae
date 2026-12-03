import { HoraeError, canonicalJson, type Task } from '../../contracts/src/index.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { WorkspaceToolResultSchema } from '../../contracts/src/workspace.js';
import {
  ExecutionToolResultSchema,
  ExecutionRequestErrorResultSchema,
  WorkspaceLogToolResultSchema,
  type WorkspaceLogToolResult,
  type UserExecutionGrant,
  type ExecutionJob,
} from '../../contracts/src/user-execution.js';
import type {
  UserToolRequest,
  UserToolBudget,
  UserTaskState,
  UserRunRecord,
  UserWorkspace,
} from '../../contracts/src/user-task.js';

export type LocalToolRecords = Pick<Store, 'getRecord' | 'putRecord'>;
export type LocalToolArtifacts = Pick<ArtifactStore, 'put' | 'read'>;
export interface LocalSettlementHost {
  budget(taskId: string): UserToolBudget;
  state(taskId: string): UserTaskState;
  run(runId: string, taskId: string): UserRunRecord;
  save(task: Task, type: string, detail: unknown): void;
}
export interface WorkspaceLogSourceHost {
  executionGrant(taskId: string): Pick<UserExecutionGrant, 'state' | 'authorizationVersion'> | null;
  workspace(taskId: string): UserWorkspace | null;
}
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

/** Parse saved observations according to their original executor family. */
export function workspaceObservation(request: UserToolRequest, raw: unknown) {
  return (
    request.call.name === 'workspace.run' ||
    request.call.name === 'objects.transform' ||
    request.call.name === 'procedures.apply'
      ? ExecutionToolResultSchema.or(ExecutionRequestErrorResultSchema)
      : request.call.name === 'workspace.log'
        ? WorkspaceLogToolResultSchema
        : WorkspaceToolResultSchema
  ).parse(raw);
}

/** Prior disclosure never grants the remainder of an obsolete execution stream. */
export function readWorkspaceLogSource(
  records: Pick<Store, 'getRecord'>,
  host: WorkspaceLogSourceHost,
  task: Task,
  request: UserToolRequest,
): ExecutionJob | null {
  if (request.call.name !== 'workspace.log') return null;
  const grant = host.executionGrant(task.id),
    workspace = host.workspace(task.id);
  if (
    !grant ||
    grant.state !== 'ACTIVE' ||
    grant.authorizationVersion !== task.authorizationVersion ||
    !workspace ||
    workspace.state !== 'ACTIVE' ||
    workspace.authorizationVersion !== task.authorizationVersion ||
    !task.allowedCapabilities.includes('workspace.log')
  )
    return null;
  const job = records.getRecord<ExecutionJob>('execution-job', request.call.arguments.jobId);
  return job &&
    job.taskId === task.id &&
    job.workspaceId === workspace.id &&
    job.inputVersion === task.inputVersion &&
    job.contractVersion === task.contractVersion &&
    job.authorizationVersion === task.authorizationVersion &&
    job.state === 'CLEANED' &&
    job.output
    ? job
    : null;
}

/** Synchronous local result publication; caller owns the encompassing actor transaction. */
export class LocalToolSettlement {
  constructor(
    private records: LocalToolRecords,
    private artifacts: LocalToolArtifacts,
    private host: LocalSettlementHost,
  ) {}
  settle(
    task: Task,
    request: UserToolRequest,
    result: WorkspaceLogToolResult | ReturnType<typeof ExecutionRequestErrorResultSchema.parse>,
  ): void {
    const bytes = canonicalJson(result),
      artifact = this.artifacts.put(bytes);
    if (
      artifact.size > request.resultBytesReserved ||
      result.scannedBytes > request.scannedBytesReserved
    )
      fail('INVALID_LOCAL_TOOL_RESULT', 'Local evidence exceeds its allocation');
    const budget = this.host.budget(task.id);
    budget.resultBytesReserved -= request.resultBytesReserved;
    budget.resultBytesUsed += artifact.size;
    budget.scannedBytesReserved -= request.scannedBytesReserved;
    budget.scannedBytesUsed += result.scannedBytes;
    this.records.putRecord('user-tool-budget', task.id, budget);
    request.resultBytesReserved = 0;
    request.scannedBytesReserved = 0;
    request.writtenBytesReserved = 0;
    request.resultArtifactHash = artifact.hash;
    request.resultStatus = result.status;
    request.receiptArtifactHash = this.artifacts.put(
      canonicalJson({
        version: 1,
        executorVersion: 'workspace-local-v1',
        requestId: request.id,
        attemptId: request.attemptId,
        argsHash: request.argsHash,
        workspaceId: request.workspaceId,
        revisionHash: request.revisionHash,
        resultArtifactHash: artifact.hash,
      }),
    ).hash;
    request.state = result.status === 'OK' ? 'SUCCEEDED' : 'FAILED';
    request.reason = result.payload.kind === 'error' ? result.payload.code : null;
    this.records.putRecord('user-tool-request', request.id, request);
    const state = this.host.state(task.id);
    if (state.runId) {
      const run = this.host.run(state.runId, task.id);
      if (run.state === 'ACTIVE' && run.stepsAllocated >= run.maxSteps) {
        run.state = 'STOPPED';
        run.reason = 'STEP_LIMIT';
        task.status = 'READY';
        task.stopReason = 'STEP_LIMIT';
        this.records.putRecord('user-run', run.id, run);
      }
    }
    this.host.save(task, 'UserLocalToolSettled', {
      requestId: request.id,
      name: request.call.name,
      resultArtifactHash: artifact.hash,
      resultStatus: result.status,
      scannedBytes: result.scannedBytes,
      externalEffect: false,
    });
  }
}
