import { reusedPrefix } from './workspace-write-budget.js';
import { remainingReasoningSteps } from '../../contracts/src/reasoning-run-allowance.js';
import { HoraeError, canonicalJson, type Task, type Operation } from '../../contracts/src/index.js';
import {
  UserToolResultInputSchema,
  type UserToolRequest,
  type UserToolBudget,
  type UserRunRecord,
  type UserTaskState,
  type UserWorkspace,
} from '../../contracts/src/user-task.js';
import { KnowledgeToolReceiptSchema } from '../../contracts/src/user-knowledge.js';
import { BrowserToolReceiptSchema, BrowserToolResultSchema } from '../../contracts/src/browser.js';
import {
  MCP_TOOL_RESULT_BYTES,
  McpToolReceiptSchema,
  McpToolResultSchema,
} from '../../contracts/src/mcp-tool.js';
import { verifyMcpToolResult } from './mcp-tool-proof.js';
import {
  WEB_SEARCH_RESULT_BYTES,
  WebSearchReceiptSchema,
  WebSearchToolResultSchema,
} from '../../contracts/src/web-search.js';
import type {
  KnowledgeBinding,
  KnowledgeToolCall,
  KnowledgeToolResult,
} from '../../contracts/src/knowledge.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import {
  SnapshotToolProofs,
  type SnapshotToolReceipt,
  type ValidatedSnapshotResult,
} from './tool-result-proofs.js';
import type { z } from 'zod';
import type { ExecutionJob } from '../../contracts/src/user-execution.js';
import type { ObjectAuthority } from './object-state.js';
import type { ProcedureValidationAuthority } from './procedure-validation.js';

export type ToolResultInput = z.infer<typeof UserToolResultInputSchema>;
interface ToolSettlementRecords {
  getRecord<T>(
    kind: 'user-tool-request' | 'object-transform-validation',
    id: string,
  ): T | undefined;
  putRecord(
    kind:
      | 'user-tool-budget'
      | 'user-tool-request'
      | 'user-state'
      | 'user-run'
      | 'user-workspace'
      | 'workspace-revision'
      | 'execution-job',
    id: string,
    value: unknown,
  ): void;
  appendEvent(event: { taskId: string | null; type: string; payload: unknown }): number;
}
export interface ToolSettlementReads {
  task(taskId: string): Task;
  state(taskId: string): UserTaskState;
  run(runId: string, taskId: string): UserRunRecord;
  budget(taskId: string): UserToolBudget;
  current(task: Task, request: UserToolRequest): boolean;
  workspace(taskId: string): UserWorkspace | null;
  tools(taskId: string): UserToolRequest[];
  pendingTools(taskId: string): UserToolRequest[];
  operations(taskId: string): Operation[];
  costBoundViolated(taskId: string): boolean;
  verifyKnowledgeResult(
    binding: KnowledgeBinding,
    call: KnowledgeToolCall,
    result: unknown,
    ranking?: UserToolRequest['knowledgeRanking'],
  ): KnowledgeToolResult;
  view(taskId: string): TaskView;
}
export interface ToolSettlementHost {
  finishObjects(task: Task, job: ExecutionJob): ReturnType<ObjectAuthority['finish']>;
  finishProcedure(
    task: Task,
    job: ExecutionJob,
  ): ReturnType<ProcedureValidationAuthority['finish']>;
  finishClusterJob(task: Task, job: ExecutionJob): boolean;
  fence(task: Task, input: { ownerEpoch: number }): void;
  workspaceAccount(taskId: string, used: number, reserved: number, reused?: number): void;
  materialize(
    previousRevisionHash: string,
    nextRevisionHash: string,
    taskId: string,
    requestId: string,
  ): void;
  save(task: Task, type: string, detail: unknown): void;
}
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

/** Synchronous authority settlement inside the caller's original modelTransaction. */
export class UserToolSettlement {
  constructor(
    private records: ToolSettlementRecords,
    private artifacts: Pick<ArtifactStore, 'read' | 'put'>,
    private proofs: SnapshotToolProofs,
    private read: ToolSettlementReads,
    private host: ToolSettlementHost,
  ) {}
  finishExecution(task: Task, job: ExecutionJob): void {
    const objects = this.host.finishObjects(task, job);
    const procedureValidation = this.host.finishProcedure(task, job);
    if (objects.length || procedureValidation) {
      const result = JSON.parse(this.artifacts.read(job.resultArtifactHash!).toString('utf8'));
      result.payload.objects = objects.slice(0, 32);
      result.payload.objectCount = objects.length;
      result.payload.batchValidation =
        this.records.getRecord('object-transform-validation', job.toolRequestId) ?? null;
      if (procedureValidation) result.payload.procedureValidation = procedureValidation;
      while (result.payload.objects.length && Buffer.byteLength(canonicalJson(result)) > 32768)
        result.payload.objects.pop();
      job.resultArtifactHash = this.artifacts.put(canonicalJson(result)).hash;
      this.records.putRecord('execution-job', job.id, job);
    }
    if (this.host.finishClusterJob(task, job)) return;
    const request = this.records.getRecord<UserToolRequest>(
      'user-tool-request',
      job.toolRequestId,
    )!;
    if (request.resultArtifactHash) return;
    const bytes = this.artifacts.read(job.resultArtifactHash!),
      result = JSON.parse(bytes.toString('utf8')) as { status: UserToolRequest['resultStatus'] };
    const budget = this.read.budget(task.id);
    budget.resultBytesReserved -= request.resultBytesReserved;
    budget.resultBytesUsed += bytes.length;
    budget.scannedBytesReserved -= request.scannedBytesReserved;
    this.records.putRecord('user-tool-budget', task.id, budget);
    request.resultBytesReserved = 0;
    request.scannedBytesReserved = 0;
    request.resultArtifactHash = job.resultArtifactHash;
    request.resultStatus = result.status;
    request.receiptArtifactHash = this.artifacts.put(
      canonicalJson({
        version: 1,
        executorVersion: job.descriptor.environment.profile,
        requestId: request.id,
        attemptId: request.attemptId,
        jobId: job.id,
        argsHash: request.argsHash,
        resultArtifactHash: job.resultArtifactHash,
      }),
    ).hash;
    const current = this.read.current(task, request);
    request.state = current ? (result.status === 'ERROR' ? 'FAILED' : 'SUCCEEDED') : 'STALE';
    request.reason = current ? null : 'HISTORICAL_EXECUTION_RESULT';
    this.records.putRecord('user-tool-request', request.id, request);
    const state = this.read.state(task.id);
    if (current && state.runId) {
      const run = this.read.run(state.runId, task.id);
      if (run.state === 'PAUSING') {
        run.state = 'PAUSED';
        run.reason = 'USER_PAUSED';
      } else if (run.state === 'ACTIVE' && remainingReasoningSteps(run) <= 0) {
        const exceeded = this.read.costBoundViolated(task.id);
        run.state = 'STOPPED';
        run.reason = exceeded ? 'COST_BOUND_EXCEEDED' : 'STEP_LIMIT';
        task.status = exceeded ? 'BLOCKED' : 'READY';
        task.stopReason = run.reason;
      }
      this.records.putRecord('user-run', run.id, run);
    }
  }

  settle(input: ToolResultInput): TaskView {
    const task = this.read.task(input.taskId);
    this.host.fence(task, input);
    const request = this.records.getRecord<UserToolRequest>('user-tool-request', input.requestId);
    if (!request || request.taskId !== task.id) fail('NOT_FOUND', 'Tool request is unavailable');
    if (request.research || request.call.name.startsWith('research.'))
      fail(
        'INTERNAL_TOOL_AUTHORITY_REQUIRED',
        'Research results are settled by the state actor only',
      );
    if (request.knowledge)
      return this.settleKnowledgeTool(task, request, input.receiptArtifactHash);
    if (['browser.control', 'net.search', 'mcp.catalog', 'mcp.call'].includes(request.call.name))
      return this.settleExternalTool(task, request, input.receiptArtifactHash);
    if (request.call.name === 'agent.delegate')
      fail('SUBAGENT_AUTHORITY_REQUIRED', 'Delegate receipts are derived from the child ledger');
    if (['workspace.run', 'workspace.log'].includes(request.call.name))
      fail(
        'EXECUTION_AUTHORITY_REQUIRED',
        'Execution results require independently observed job settlement',
      );
    const receipt = this.proofs.receipt(request, input.receiptArtifactHash);
    if (request.receiptArtifactHash) {
      if (request.receiptArtifactHash !== input.receiptArtifactHash)
        fail('RESULT_CONFLICT', 'Tool result is immutable');
      return this.read.view(task.id);
    }
    if (!['DISPATCHED', 'RECOVERY_REQUIRED', 'STALE'].includes(request.state))
      fail('INVALID_TRANSITION', 'Tool was not dispatched');
    const proof = this.proofs.result(request, receipt);
    return this.settleSnapshot(task, request, input.receiptArtifactHash, receipt, proof);
  }

  /** A successful edit retires the frozen head used by its later siblings.
   * Look up pending requests while the previous revision is still current.
   * Never rebase or release these calls. Native replay needs a terminal state
   * for each call, but a never-dispatched call has no executor receipt. */
  private retireQueuedSiblings(task: Task, edited: UserToolRequest) {
    const retired: Array<{ requestId: string; reason: string }> = [];
    for (const sibling of this.read.pendingTools(task.id)) {
      if (
        sibling.state !== 'QUEUED' ||
        sibling.taskId !== task.id ||
        sibling.sourceTurnId !== edited.sourceTurnId ||
        sibling.sourceOperationId !== edited.sourceOperationId ||
        (sibling.batchIndex ?? 0) <= (edited.batchIndex ?? 0) ||
        !sibling.call.name.startsWith('workspace.') ||
        sibling.workspaceId !== edited.workspaceId ||
        sibling.revisionHash !== edited.revisionHash
      )
        continue;
      sibling.state = 'STALE';
      sibling.reason = 'BATCH_WORKSPACE_CHANGED_NOT_EXECUTED';
      sibling.settledAt = new Date().toISOString();
      this.records.putRecord('user-tool-request', sibling.id, sibling);
      retired.push({ requestId: sibling.id, reason: sibling.reason });
    }
    return retired;
  }

  private settleSnapshot(
    task: Task,
    request: UserToolRequest,
    receiptArtifactHash: string,
    receipt: SnapshotToolReceipt,
    proof: ValidatedSnapshotResult,
  ): TaskView {
    const { bytes, result, nextRevision } = proof;
    if (request.state !== 'STALE') {
      const budget = this.read.budget(task.id);
      budget.resultBytesReserved -= request.resultBytesReserved;
      budget.resultBytesUsed += bytes.length;
      budget.scannedBytesReserved -= request.scannedBytesReserved;
      budget.scannedBytesUsed += result.scannedBytes;
      this.records.putRecord('user-tool-budget', task.id, budget);
    }
    request.resultBytesReserved = 0;
    request.scannedBytesReserved = 0;
    request.resultArtifactHash = receipt.resultArtifactHash;
    request.receiptArtifactHash = receiptArtifactHash;
    request.resultStatus = result.status;
    const current = this.read.current(task, request);
    const workspace = this.read.workspace(task.id);
    if (request.workspaceId && request.state !== 'STALE')
      this.host.workspaceAccount(
        task.id,
        result.payload.kind === 'edit'
          ? result.payload.writtenBytes
          : result.status === 'ERROR'
            ? (request.writtenBytesReserved ?? 0)
            : 0,
        -(request.writtenBytesReserved ?? 0),
        result.status === 'OK' &&
          result.payload.kind === 'edit' &&
          request.call.name === 'workspace.edit'
          ? reusedPrefix(
              request.call.arguments.edits,
              result.payload.writtenBytes,
              result.scannedBytes,
            )
          : 0,
      );
    let retired: Array<{ requestId: string; reason: string }> = [];
    if (workspace && workspace.id === request.workspaceId) {
      if (current && nextRevision && result.payload.kind === 'edit') {
        this.host.materialize(
          request.revisionHash!,
          result.payload.nextRevisionHash,
          task.id,
          request.id,
        );
        if (request.revisionHash !== result.payload.nextRevisionHash)
          retired = this.retireQueuedSiblings(task, request);
        workspace.revisionHash = result.payload.nextRevisionHash;
        workspace.sequence = nextRevision.sequence;
        workspace.review = null;
        this.records.putRecord('workspace-revision', workspace.revisionHash, {
          taskId: task.id,
          workspaceId: workspace.id,
          revisionHash: workspace.revisionHash,
        });
        const state = this.read.state(task.id);
        state.candidate = null;
        this.records.putRecord('user-state', task.id, state);
      }
      this.records.putRecord('user-workspace', task.id, workspace);
    }
    request.writtenBytesReserved = 0;
    request.state = current ? (result.status === 'OK' ? 'SUCCEEDED' : 'FAILED') : 'STALE';
    request.reason = current
      ? result.payload.kind === 'error'
        ? result.payload.code
        : null
      : 'HISTORICAL_TOOL_RESULT';
    request.settledAt = new Date().toISOString();
    this.records.putRecord('user-tool-request', request.id, request);
    if (current) {
      const state = this.read.state(task.id);
      if (state.runId) {
        const run = this.read.run(state.runId, task.id);
        if (
          run.state === 'PAUSING' &&
          !this.read.tools(task.id).some((r) => r.state === 'DISPATCHED') &&
          !this.read.operations(task.id).some((o) => o.status === 'DISPATCHED')
        ) {
          run.state = 'PAUSED';
          run.reason = 'USER_PAUSED';
          this.records.putRecord('user-run', run.id, run);
        } else if (
          run.state === 'ACTIVE' &&
          remainingReasoningSteps(run) <= 0 &&
          !this.read.pendingTools(task.id).length &&
          !this.read
            .operations(task.id)
            .some((operation) => ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(operation.status))
        ) {
          // A final local tool can resume without provider credentials. Its
          // settlement must close the exhausted run without admitting another
          // model turn merely to discover that the step limit was reached.
          const exceeded = this.read.costBoundViolated(task.id);
          run.state = 'STOPPED';
          run.reason = exceeded ? 'COST_BOUND_EXCEEDED' : 'STEP_LIMIT';
          task.status = exceeded ? 'BLOCKED' : 'READY';
          task.stopReason = run.reason;
          this.records.putRecord('user-run', run.id, run);
        }
      }
    }
    this.records.appendEvent({
      taskId: task.id,
      type: 'UserToolResultRecorded',
      payload: {
        requestId: request.id,
        attemptId: request.attemptId,
        resultArtifactHash: request.resultArtifactHash,
        status: request.resultStatus,
        historical: !current,
        scannedBytes: result.scannedBytes,
        resultBytes: bytes.length,
      },
    });
    if (current) this.host.save(task, 'UserToolStateChanged', { requestId: request.id });
    for (const detail of retired) this.host.save(task, 'UserToolStateChanged', detail);
    return this.read.view(task.id);
  }

  private settleKnowledgeTool(task: Task, request: UserToolRequest, receiptHash: string): TaskView {
    const receiptBytes = this.artifacts.read(receiptHash);
    if (receiptBytes.length > 8192) fail('INVALID_TOOL_RECEIPT', 'Receipt too large');
    const receipt = KnowledgeToolReceiptSchema.parse(JSON.parse(receiptBytes.toString('utf8')));
    if (
      receipt.requestId !== request.id ||
      receipt.attemptId !== request.attemptId ||
      receipt.argsHash !== request.argsHash ||
      canonicalJson(receipt.knowledge) !== canonicalJson(request.knowledge)
    )
      fail('TOOL_RECEIPT_MISMATCH', 'Knowledge receipt differs from issued attempt');
    if (request.receiptArtifactHash) {
      if (request.receiptArtifactHash !== receiptHash)
        fail('RESULT_CONFLICT', 'Result is immutable');
      return this.read.view(task.id);
    }
    if (!['DISPATCHED', 'RECOVERY_REQUIRED', 'STALE'].includes(request.state))
      fail('INVALID_TRANSITION', 'Knowledge tool was not dispatched');
    const bytes = this.artifacts.read(receipt.resultArtifactHash);
    if (bytes.length > 32768) fail('INVALID_TOOL_RECEIPT', 'Knowledge result exceeds byte bound');
    const result = this.read.verifyKnowledgeResult(
      request.knowledge!,
      request.call as KnowledgeToolCall,
      JSON.parse(bytes.toString('utf8')),
      request.knowledgeRanking,
    );
    if (request.state !== 'STALE' && result.scannedBytes > request.scannedBytesReserved)
      fail('INVALID_TOOL_RECEIPT', 'Knowledge scan exceeds reservation');
    if (request.state !== 'STALE') {
      const budget = this.read.budget(task.id);
      budget.resultBytesReserved -= request.resultBytesReserved;
      budget.resultBytesUsed += bytes.length;
      budget.scannedBytesReserved -= request.scannedBytesReserved;
      budget.scannedBytesUsed += result.scannedBytes;
      this.records.putRecord('user-tool-budget', task.id, budget);
    }
    request.resultBytesReserved = 0;
    request.scannedBytesReserved = 0;
    request.resultArtifactHash = receipt.resultArtifactHash;
    request.receiptArtifactHash = receiptHash;
    request.resultStatus = result.status;
    const current = this.read.current(task, request);
    request.state = current ? (result.status === 'OK' ? 'SUCCEEDED' : 'FAILED') : 'STALE';
    request.reason = current ? null : 'HISTORICAL_KNOWLEDGE_RESULT';
    this.records.putRecord('user-tool-request', request.id, request);
    const state = this.read.state(task.id);
    if (current && state.runId) {
      const run = this.read.run(state.runId, task.id);
      if (run.state === 'PAUSING') {
        run.state = 'PAUSED';
        run.reason = 'USER_PAUSED';
      } else if (run.state === 'ACTIVE' && remainingReasoningSteps(run) <= 0) {
        run.state = 'STOPPED';
        run.reason = 'STEP_LIMIT';
        task.status = 'READY';
        task.stopReason = 'STEP_LIMIT';
      }
      this.records.putRecord('user-run', run.id, run);
    }
    this.host.save(task, 'UserKnowledgeToolSettled', {
      requestId: request.id,
      resultArtifactHash: receipt.resultArtifactHash,
      status: result.status,
      current,
      ...request.knowledge,
    });
    return this.read.view(task.id);
  }

  private settleExternalTool(
    task: Task,
    request: UserToolRequest,
    receiptArtifactHash: string,
  ): TaskView {
    const receiptBytes = this.artifacts.read(receiptArtifactHash);
    if (receiptBytes.length > 8_192)
      fail('INVALID_TOOL_RECEIPT', 'External tool receipt envelope is too large');
    const search = request.call.name === 'net.search' ? request.call : null;
    const mcp = request.call.name === 'mcp.catalog' || request.call.name === 'mcp.call';
    const receipt = (
      search ? WebSearchReceiptSchema : mcp ? McpToolReceiptSchema : BrowserToolReceiptSchema
    ).parse(JSON.parse(receiptBytes.toString('utf8')));
    if (
      receipt.requestId !== request.id ||
      receipt.attemptId !== request.attemptId ||
      receipt.argsHash !== request.argsHash ||
      ('profileRevision' in receipt && receipt.profileRevision !== request.webSearchRevision) ||
      ('binding' in receipt &&
        canonicalJson(receipt.binding) !== canonicalJson(request.mcpBinding ?? null))
    )
      fail('TOOL_RECEIPT_MISMATCH', 'Receipt does not match the dispatched external tool attempt');
    if (request.receiptArtifactHash) {
      if (request.receiptArtifactHash !== receiptArtifactHash)
        fail('RESULT_CONFLICT', 'External tool result is immutable');
      return this.read.view(task.id);
    }
    if (!['DISPATCHED', 'RECOVERY_REQUIRED', 'STALE'].includes(request.state))
      fail('INVALID_TRANSITION', 'External tool was not dispatched');
    const bytes = this.artifacts.read(receipt.resultArtifactHash);
    const raw = JSON.parse(bytes.toString('utf8'));
    const mcpResult = mcp ? McpToolResultSchema.parse(raw) : null;
    if (mcpResult) verifyMcpToolResult(request, mcpResult);
    const searchResult = search ? WebSearchToolResultSchema.parse(raw) : null;
    const result = mcpResult ?? searchResult ?? BrowserToolResultSchema.parse(raw);
    if ('userFeedback' in result)
      fail('INVALID_TOOL_RECEIPT', 'User approval feedback requires a local decision');
    if (
      search &&
      searchResult?.status === 'OK' &&
      (receipt.executorVersion !== searchResult.payload.provider + '-search-v1' ||
        searchResult.payload.query !== search.arguments.query ||
        searchResult.payload.results.length > search.arguments.limit)
    )
      fail('TOOL_RECEIPT_MISMATCH', 'Search result does not match the authorized query');
    const scannedBytes = 'scannedBytes' in result ? result.scannedBytes : 0;
    const lateIntegration =
      (!!search || mcp) && request.state === 'STALE' && !request.resultBytesReserved;
    const resultLimit = lateIntegration
      ? mcp
        ? MCP_TOOL_RESULT_BYTES
        : WEB_SEARCH_RESULT_BYTES
      : request.resultBytesReserved;
    if (bytes.length > resultLimit || scannedBytes > request.scannedBytesReserved)
      fail('INVALID_TOOL_RECEIPT', 'External tool result exceeds its frozen allocation');
    const current = this.read.current(task, request);
    const budget = this.read.budget(task.id);
    budget.resultBytesReserved = Math.max(
      0,
      budget.resultBytesReserved - request.resultBytesReserved,
    );
    if (!lateIntegration) budget.resultBytesUsed += bytes.length;
    budget.scannedBytesReserved = Math.max(
      0,
      budget.scannedBytesReserved - request.scannedBytesReserved,
    );
    budget.scannedBytesUsed += scannedBytes;
    this.records.putRecord('user-tool-budget', task.id, budget);
    request.resultBytesReserved = 0;
    request.scannedBytesReserved = 0;
    request.writtenBytesReserved = 0;
    request.resultArtifactHash = receipt.resultArtifactHash;
    request.receiptArtifactHash = receiptArtifactHash;
    request.resultStatus = result.status;
    request.state = current ? (result.status === 'OK' ? 'SUCCEEDED' : 'FAILED') : 'STALE';
    request.reason = !current
      ? 'HISTORICAL_TOOL_RESULT'
      : searchResult?.status === 'ERROR'
        ? searchResult.payload.code
        : null;
    request.settledAt = new Date().toISOString();
    this.records.putRecord('user-tool-request', request.id, request);
    if (current) {
      const state = this.read.state(task.id);
      if (state.runId) {
        const run = this.read.run(state.runId, task.id);
        if (run.state === 'ACTIVE' && remainingReasoningSteps(run) <= 0) {
          const exceeded = this.read.costBoundViolated(task.id);
          run.state = 'STOPPED';
          run.reason = exceeded ? 'COST_BOUND_EXCEEDED' : 'STEP_LIMIT';
          task.status = exceeded ? 'BLOCKED' : 'READY';
          task.stopReason = run.reason;
          this.records.putRecord('user-run', run.id, run);
        }
      }
    }
    this.records.appendEvent({
      taskId: task.id,
      type: 'UserToolResultRecorded',
      payload: {
        requestId: request.id,
        attemptId: request.attemptId,
        resultArtifactHash: request.resultArtifactHash,
        status: request.resultStatus,
        historical: !current,
        scannedBytes,
        resultBytes: bytes.length,
      },
    });
    if (current) this.host.save(task, 'UserToolStateChanged', { requestId: request.id });
    return this.read.view(task.id);
  }
}
