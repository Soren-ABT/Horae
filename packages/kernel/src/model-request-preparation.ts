import { randomUUID } from 'node:crypto';
import {
  CommandSchema,
  HoraeError,
  canonicalJson,
  type Command,
  type Task,
  type ModelExecutionRecord,
} from '../../contracts/src/index.js';
import { ModelRequestArtifactSchema } from '../../contracts/src/model-execution.js';
import type { ConnectionRecord } from '../../contracts/src/connections.js';
import type { CollaborationSlot } from '../../contracts/src/collaboration.js';
import type { ClusterScope, ClusterTurn } from '../../contracts/src/cluster.js';
import type { UserRunRecord, UserTaskState } from '../../contracts/src/user-task.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import type { RuntimeRef } from '../../contracts/src/runtime.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import type { ContextPreparation, ContextManagementAuthority } from './context-management.js';
import type { MemoryMaintenanceAuthority } from './memory-maintenance.js';
import type { NativeSessionAuthority } from './native-session.js';
import type { ClusterAuthority } from './cluster-state.js';
import {
  endpointProfileFor,
  ConnectionConfigSchema as ParseConnectionConfig,
} from '../../providers/src/types.js';
import { estimateReservation } from '../../providers/src/billing.js';
interface RequestRecords {
  getRecord<T>(
    kind: 'model-execution' | 'cluster-scope' | 'cluster-operation' | 'operation',
    id: string,
  ): T | undefined;
  putRecord(kind: 'model-execution', id: string, value: ModelExecutionRecord): void;
}
export interface ModelRequestHost {
  readonly ownerEpoch: number;
  task(taskId: string): Task;
  active(task: Task): void;
  run(runId: string, taskId: string): UserRunRecord;
  state(taskId: string): UserTaskState;
  contextCurrent: ContextManagementAuthority['isCurrent'];
  connection(binding: CollaborationSlot['modelBinding']): ConnectionRecord;
  clusterView: ClusterAuthority['view'];
  view(taskId: string): TaskView;
  maxActive(taskId: string): number | undefined;
  collaborationBudget(task: Task): number;
  maintenanceRemaining: MemoryMaintenanceAuthority['remaining'];
  runtimeRef(taskId: string): RuntimeRef | undefined;
  assertRuntimeAdmission(taskId: string): void;
  nativePrepare: NativeSessionAuthority['prepare'];
  admit(command: Command): void;
  freezeCandidate(task: Task, execution: ModelExecutionRecord): void;
}
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
/** Synchronous context-manager/worker request admission; external model execution stays elsewhere. */
export class ModelRequestPreparation {
  constructor(
    private records: RequestRecords,
    private artifacts: Pick<ArtifactStore, 'read' | 'put'>,
    private host: ModelRequestHost,
  ) {}
  prepareContext(input: ContextPreparation): ModelExecutionRecord {
    const { job, operationId } = input;
    const task = this.host.task(job.consumer.taskId);
    if (!job.maintenance) this.host.active(task);
    if (!this.host.contextCurrent(task, job))
      fail('CONTEXT_JOB_STALE', 'Management job is no longer current');
    const run = this.host.run(job.consumer.runId, task.id);
    if (!job.maintenance && run.runtimeOwnerEpoch !== this.host.ownerEpoch)
      fail('RUN_AUTH_EXPIRED', 'Run requires resume');
    const slot = input.slot ?? job.slot,
      binding = slot.modelBinding,
      connection = this.host.connection(binding);
    if (slot.priceProfile.unit !== task.budgetUnit)
      fail('BUDGET_UNIT_MISMATCH', 'Management must use the task accounting unit');
    const reserve = estimateReservation(slot.priceProfile).reserveMicroUsd;
    const cluster = this.host.clusterView({ taskId: task.id });
    const activeCalls = this.host
      .view(task.id)
      .operations.filter(
        (o) =>
          o.capability === 'model.generate' &&
          ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status),
      );
    const maxActive = cluster.plan?.maxActive ?? this.host.maxActive(task.id) ?? 1;
    const providerActive = activeCalls.filter(
      (o) =>
        this.records.getRecord<ModelExecutionRecord>('model-execution', o.id)?.binding.provider ===
        binding.provider,
    ).length;
    if (
      activeCalls.length >= maxActive ||
      (cluster.plan && providerActive >= cluster.plan.providerConcurrency[binding.provider])
    )
      fail('CONTEXT_CONCURRENCY', 'Task model concurrency is occupied');
    const protectedBudget = Math.max(
      this.host.collaborationBudget(task),
      task.budgetUnit === 'modelCalls'
        ? Math.max(1, cluster.minimumRootCalls)
        : cluster.protectedRootMicroUsd,
    );
    if (job.consumer.scopeId) {
      const scope = this.records.getRecord<ClusterScope>('cluster-scope', job.consumer.scopeId)!;
      const scopeCost = this.host.view(task.id).operations.reduce((n, op) => {
        const execution = this.records.getRecord<ModelExecutionRecord>('model-execution', op.id);
        const scopedTurn = this.records.getRecord<ClusterTurn>('cluster-operation', op.id);
        return execution?.consumer?.scopeId === scope.id || scopedTurn?.scopeId === scope.id
          ? n + (op.actualCost ?? op.reserve)
          : n;
      }, 0);
      if (
        scopeCost + reserve + estimateReservation(scope.slot.priceProfile).reserveMicroUsd >
        scope.budgetMicroUsd
      )
        fail('CONTEXT_SCOPE_BUDGET_PROTECTED', 'The worker allocation is needed by its executor');
    }
    if (job.maintenance && this.host.maintenanceRemaining(job) < reserve)
      fail('MEMORY_MAINTENANCE_BUDGET', 'Maintenance allocation is exhausted');
    if (
      this.host.view(task.id).budget.available <
      reserve + (job.maintenance ? 0 : protectedBudget)
    )
      fail('CONTEXT_BUDGET_PROTECTED', 'Remaining task allocation is needed by the executor');
    const { execution, requestArtifactHash } = this.contextExecution(
      input,
      task,
      slot,
      binding,
      connection,
    );
    this.host.admit(
      CommandSchema.parse({
        id: randomUUID(),
        protocolVersion: 1,
        type: 'operation.admit',
        payload: {
          taskId: task.id,
          ownerEpoch: task.ownerEpoch,
          expectedRevision: task.revision,
          operationId,
          capability: 'model.generate',
          resourceKey: `model:${task.id}:context:${job.consumer.scopeId ?? 'root'}`,
          reserve,
          arguments: {
            requestArtifactHash,
            priceProfileHash: binding.priceProfileHash,
            contextJobId: job.id,
          },
          replayPolicy: 'NEVER',
        },
      }),
    );
    if (!this.records.getRecord('operation', operationId))
      fail('BUDGET_EXCEEDED', 'Management reservation denied');
    this.host.freezeCandidate(task, execution);
    this.records.putRecord('model-execution', operationId, execution);
    return execution;
  }
  private contextExecution(
    input: ContextPreparation,
    task: Task,
    slot: CollaborationSlot,
    binding: CollaborationSlot['modelBinding'],
    connection: ConnectionRecord,
  ) {
    const { job, operationId, turnKey, contextArtifactHash, prompt, maxOutputTokens } = input;
    const request = ModelRequestArtifactSchema.parse({
      version: 1,
      kind: 'context-management-request',
      contextJobId: job.id,
      taskId: task.id,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      logicalTurnId: turnKey,
      contextArtifactHash,
      connectionId: binding.connectionId,
      connectionRevision: binding.connectionRevision,
      priceProfileHash: binding.priceProfileHash,
      request: input.request ?? { prompt, maxOutputTokens },
    });
    const requestArtifactHash = this.artifacts.put(canonicalJson(request)).hash;
    const endpoint = new URL(binding.endpoint).href.replace(/\/$/, '');
    const execution: ModelExecutionRecord = {
      contextJobId: job.id,
      consumer: {
        taskId: task.id,
        runId: job.consumer.runId,
        scopeId: job.consumer.scopeId,
        workUnitId: null,
      },
      originRuntime: this.host.runtimeRef(task.id)!,
      operationId,
      taskId: task.id,
      requestArtifactHash,
      contextArtifactHash,
      request: request.request,
      maxOutputTokens,
      config: ParseConnectionConfig.parse({
        id: connection.id,
        label: connection.label,
        provider: binding.provider,
        model: binding.model,
        revision: binding.connectionRevision,
        baseUrl: endpoint,
        ...(connection.backend ? { backend: connection.backend } : {}),
        ...(binding.parameters ? { parameters: binding.parameters } : {}),
        endpointProfile: endpointProfileFor(binding.provider, endpoint),
        capabilities: {
          streaming: true,
          nativeContinuation: false,
          tools: false,
          reasoning: false,
        },
      }) as ModelExecutionRecord['config'],
      priceProfile: slot.priceProfile,
      priceProfileHash: binding.priceProfileHash,
      binding,
      turnKey,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
    };
    return { execution, requestArtifactHash };
  }
  prepareCluster(
    task: Task,
    scope: ClusterScope,
    turn: ClusterTurn,
    prompt: string,
  ): ModelExecutionRecord {
    this.host.assertRuntimeAdmission(task.id);
    this.host.active(task);
    if (scope.slot.priceProfile.unit !== task.budgetUnit)
      fail('BUDGET_UNIT_MISMATCH', 'Worker accounting must use the root task unit');
    this.host.connection(scope.slot.modelBinding);
    const binding = scope.slot.modelBinding,
      connection = this.host.connection(binding),
      turnKey = `cluster-${scope.id}-${scope.epoch}-${turn.ordinal}`;
    const native = this.host.nativePrepare({
      task,
      scopeId: scope.id,
      scopeEpoch: scope.epoch,
      turnId: turn.id,
      operationId: turn.operationId,
      binding,
      prompt,
      contextArtifactHash: turn.contextArtifactHash,
      maxOutputTokens: scope.slot.maxOutputTokens,
      inputCeiling: scope.slot.priceProfile.inputTokenCeiling,
      priceProfile: scope.slot.priceProfile,
    });
    const manifest = ModelRequestArtifactSchema.parse({
      version: 1,
      kind: 'model-text-request',
      taskId: task.id,
      turnId: turn.id,
      contextArtifactHash: turn.contextArtifactHash,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      logicalTurnId: turnKey,
      connectionId: binding.connectionId,
      connectionRevision: binding.connectionRevision,
      priceProfileHash: binding.priceProfileHash,
      request: native.request,
      ...(native.sessionId ? { nativeSessionId: native.sessionId } : {}),
    });
    turn.requestArtifactHash = this.artifacts.put(canonicalJson(manifest)).hash;
    const endpoint = new URL(binding.endpoint).href.replace(/\/$/, ''),
      execution: ModelExecutionRecord = {
        consumer: {
          taskId: task.id,
          runId: this.host.state(task.id).runId!,
          scopeId: scope.id,
          workUnitId: null,
        },
        ...(this.host.runtimeRef(task.id) ? { originRuntime: this.host.runtimeRef(task.id)! } : {}),
        operationId: turn.operationId,
        taskId: task.id,
        turnId: turn.id,
        contextArtifactHash: turn.contextArtifactHash,
        requestArtifactHash: turn.requestArtifactHash,
        request: manifest.request,
        ...(native.sessionId ? { nativeSessionId: native.sessionId } : {}),
        maxOutputTokens: scope.slot.maxOutputTokens,
        config: ParseConnectionConfig.parse({
          id: connection.id,
          label: connection.label,
          provider: binding.provider,
          model: binding.model,
          revision: binding.connectionRevision,
          baseUrl: endpoint,
          ...(connection.backend ? { backend: connection.backend } : {}),
          ...(binding.parameters ? { parameters: binding.parameters } : {}),
          endpointProfile: endpointProfileFor(binding.provider, endpoint),
          capabilities: {
            streaming: true,
            nativeContinuation: !!native.request.native,
            tools: !!native.request.native,
            reasoning: !!native.request.native,
          },
        }) as ModelExecutionRecord['config'],
        priceProfile: scope.slot.priceProfile,
        priceProfileHash: binding.priceProfileHash,
        binding,
        turnKey,
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion,
      };
    this.host.admit(
      CommandSchema.parse({
        id: randomUUID(),
        protocolVersion: 1,
        type: 'operation.admit',
        payload: {
          taskId: task.id,
          ownerEpoch: task.ownerEpoch,
          expectedRevision: task.revision,
          operationId: turn.operationId,
          capability: 'model.generate',
          resourceKey: `model:${task.id}:${scope.id}`,
          reserve: estimateReservation(scope.slot.priceProfile).reserveMicroUsd,
          arguments: {
            requestArtifactHash: turn.requestArtifactHash,
            priceProfileHash: binding.priceProfileHash,
            scopeId: scope.id,
            scopeEpoch: scope.epoch,
          },
          replayPolicy: 'NEVER',
        },
      }),
    );
    if (!this.records.getRecord('operation', turn.operationId))
      fail('BUDGET_EXCEEDED', 'Cluster turn reservation denied');
    this.host.freezeCandidate(task, execution);
    this.records.putRecord('model-execution', execution.operationId, execution);
    return execution;
  }
}
