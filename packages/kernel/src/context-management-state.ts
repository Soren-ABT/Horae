import { findTaskRun } from './task-run-record.js';
import {
  canonicalJson,
  HoraeError,
  type Task,
  type ModelExecutionRecord,
} from '../../contracts/src/index.js';
import {
  type ContextBlock,
  type ContextConsumerRef,
  type ContextJob,
  type ManagerReply,
} from '../../contracts/src/context-management.js';
import type { KnowledgeBinding } from '../../contracts/src/knowledge.js';

import {
  USER_TASK_LIMITS,
  type UserToolBudget,
  type UserTaskState,
} from '../../contracts/src/user-task.js';
import type { ClusterScope } from '../../contracts/src/cluster.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';

import { HarnessPolicyAuthority } from './harness-policy.js';
import { managedPolicy } from '../../contracts/src/runtime-learning.js';

import { RuntimeAuthority } from './runtime-state.js';
import { TaskMemoryAuthority } from './context-runtime.js';
import { ProjectMemoryAuthority } from './project-memory.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import { ObjectAuthority } from './object-state.js';
import { ProcedureAuthority } from './procedure-state.js';

import { contextDigest } from './context-candidates.js';

import { MemoryDiscoveryAuthority } from './memory-discovery.js';

import { MemoryMaintenanceAuthority } from './memory-maintenance.js';
import { ContextRetrievalAuthority } from './context-retrieval.js';
import { ContextDocumentAuthority } from './context-documents.js';
import { ReadingPlanAuthority } from './reading-plan.js';

import {
  contextJobOperation,
  findContextJob,
  taskContextJobs,
  terminal,
} from './context-job-reads.js';
import { cancelAdmittedOperation } from './operation-yield.js';
import { ContextSourceDirectory } from './context-source-directory.js';
import { recallStagePages, stageHistory } from './stage-recall.js';
export { terminal };
export const keyOf = (c: ContextConsumerRef) =>
  `${c.taskId}:${c.runId}:${c.scopeId ?? 'root'}:${c.scopeEpoch}`;
export interface ConsumerState {
  jobId: string;
  triggerHash: string;
  selectedIds: string[];
  rebase: number;
  publicationJobId?: string;
  clearRevision?: number;
  clearArtifactHashes?: string[];
  clearActions?: Array<{ revision: number; artifactHashes: string[] }>;
}
export interface ContextPreparation {
  slot?: ContextJob['slot'];
  request?: ModelExecutionRecord['request'];
  job: ContextJob;
  operationId: string;
  turnKey: string;
  contextArtifactHash: string;
  prompt: string;
  maxOutputTokens: number;
}
/** Owns management job validity, terminal transitions, source grants and read accounting. */
export class ContextManagementState {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  get(id: string): ContextJob {
    const job = findContextJob(this.store, id);
    if (!job) throw new HoraeError('CONTEXT_JOB_NOT_FOUND', 'Context job is unavailable');
    return job;
  }
  rendered(task: Task, jobId: string, result: Parameters<ContextDocumentAuthority['rendered']>[1]) {
    const job = this.get(jobId);
    if (!this.isCurrent(task, job))
      throw new HoraeError('CONTEXT_JOB_STALE', 'Page consumer changed while rendering');
    new ContextDocumentAuthority(this.store, this.artifacts).rendered(job, result);
    this.put(job);
    return job;
  }
  put(job: ContextJob) {
    this.store.putRecord('context-job', job.id, job);
  }
  sync(task: Task) {
    for (const job of taskContextJobs(this.store, task.id, 'unsettled'))
      if (!this.isCurrent(task, job))
        this.finish(job, task.status === 'CANCELLED' ? 'CANCELLED' : 'STALE', 'CONSUMER_CHANGED');
  }
  abandon(id: string, reason: string) {
    const job = this.get(id);
    if (terminal(job)) return job;
    const op = contextJobOperation(this.store, job)?.op;
    this.finish(
      job,
      op && ['DISPATCHED', 'UNKNOWN'].includes(op.status) ? 'RECOVERY_REQUIRED' : 'FALLBACK',
      reason,
    );
    return job;
  }
  policy(taskId: string) {
    const policy = new HarnessPolicyAuthority(this.store, this.artifacts).current(taskId);
    const manifest = managedPolicy(policy.manifest);
    return policy.hash && manifest?.manager.enabled ? { ...policy, manifest } : null;
  }
  limits(job: ContextJob) {
    const p = managedPolicy(
      new HarnessPolicyAuthority(this.store, this.artifacts).get(job.policyHash).manifest,
    );
    if (!p)
      throw new HoraeError('CONTEXT_POLICY_CHANGED', 'Context policy does not support management');
    return p.manager;
  }
  consumerState(taskId: string, scopeId: string | null) {
    const scope = scopeId ? this.store.getRecord<ClusterScope>('cluster-scope', scopeId) : null;
    return contextDigest({
      workspace: scope
        ? scope.workspaceRevisionHash
        : (this.store.getRecord<{ revisionHash: string }>('user-workspace', taskId)?.revisionHash ??
          null),
      dependencies: (scope?.dependencies ?? []).map((id) => {
        const source = this.store.getRecord<ClusterScope>('cluster-scope', id);
        return [id, source?.epoch ?? null, source?.resolution ?? null, source?.candidate ?? null];
      }),
      inbox: this.store
        .recordsForTask<{ taskId: string; to: string; id: string; status: string }>(
          'cluster-message',
          taskId,
        )
        .filter((m) => m.to === (scopeId ?? 'root') && m.status === 'RECEIVED')
        .map((m) => m.id)
        .sort(),
    });
  }
  isCurrent(task: Task, job: ContextJob): boolean {
    if (job.maintenance)
      return new MemoryMaintenanceAuthority(this.store, this.artifacts).current(task, job);
    const state = this.store.getRecord<UserTaskState>('user-state', task.id);
    const run = findTaskRun(this.store, task.id, job.consumer.runId);
    const runtime = new RuntimeAuthority(this.store, this.artifacts).binding(task.id);
    const scope = job.consumer.scopeId
      ? this.store.getRecord<ClusterScope>('cluster-scope', job.consumer.scopeId)
      : null;
    return (
      task.id === job.consumer.taskId &&
      !['CANCELLED', 'ACCEPTED'].includes(task.status) &&
      task.authorizationVersion === job.authorizationVersion &&
      task.inputVersion === job.inputVersion &&
      task.contractVersion === job.contractVersion &&
      state?.runId === job.consumer.runId &&
      run?.state === 'ACTIVE' &&
      runtime?.generation === job.generation &&
      this.consumerState(task.id, job.consumer.scopeId) === job.consumerStateHash &&
      new HarnessPolicyAuthority(this.store, this.artifacts).current(task.id).hash ===
        job.policyHash &&
      (!job.consumer.scopeId ||
        (!!scope &&
          scope.taskId === task.id &&
          scope.epoch === job.consumer.scopeEpoch &&
          !['PAUSED', 'CANCELLED', 'CLOSED', 'BLOCKED'].includes(scope.state)))
    );
  }
  assertRelease(task: Task, execution: ModelExecutionRecord) {
    const job = this.get(execution.contextJobId!);
    if (
      !this.isCurrent(task, job) ||
      job.operationId !== execution.operationId ||
      terminal(job) ||
      canonicalJson((job.auxiliary?.slot ?? job.slot).modelBinding) !==
        canonicalJson(execution.binding)
    )
      throw new HoraeError('CONTEXT_JOB_STALE', 'The issued management call is no longer current');
  }
  code(error: unknown) {
    return error instanceof HoraeError ? error.code : 'CONTEXT_INVALID_RESULT';
  }
  finish(job: ContextJob, state: ContextJob['state'], reason: string | null = null) {
    if (job.auxiliary && ['FALLBACK', 'STALE', 'CANCELLED', 'RECOVERY_REQUIRED'].includes(state))
      new ContextRetrievalAuthority(this.store, this.artifacts).interrupted(
        job.auxiliary,
        state,
        reason,
      );
    if (['FALLBACK', 'NO_CHANGE', 'CANCELLED', 'STALE', 'RECOVERY_REQUIRED'].includes(state))
      new ReadingPlanAuthority(this.store, this.artifacts).pause(job, reason ?? state);
    if (['FALLBACK', 'STALE', 'CANCELLED'].includes(state) && job.operationId) {
      const op = contextJobOperation(this.store, job)?.op;
      if (op) cancelAdmittedOperation(this.store, job.consumer.taskId, op);
    }
    job.state = state;
    job.reason = reason;
    this.put(job);
    if (job.consumer.scopeId) {
      const scope = this.store.getRecord<ClusterScope>('cluster-scope', job.consumer.scopeId);
      if (
        scope?.id === job.consumer.scopeId &&
        scope.taskId === job.consumer.taskId &&
        scope.epoch === job.consumer.scopeEpoch &&
        scope.pendingContextJobId === job.id
      ) {
        scope.contextManagementRunnable = state !== 'RECOVERY_REQUIRED';
        this.store.putRecord('cluster-scope', scope.id, scope);
      }
    }
    this.store.appendEvent({
      taskId: job.consumer.taskId,
      type: 'ContextManagementState',
      payload: {
        jobId: job.id,
        state,
        reason,
        modelCalls: job.calls,
        readCalls: job.readCalls,
        readBytes: job.readBytes,
      },
    });
  }
  checkKnowledge(task: Task, job: ContextJob, binding: KnowledgeBinding) {
    const scope = {
      collectionId: binding.collectionId,
      generationHash: binding.generationHash,
      catalogHash: binding.catalogHash,
      ...(binding.documentIds ? { documentIds: binding.documentIds } : {}),
    };
    if (
      !new KnowledgeAuthority(this.store, this.artifacts).bindingAuthorized(task.id, scope) ||
      !job.knowledgeBindings.some(
        (b) =>
          b.collectionId === binding.collectionId &&
          b.generationHash === binding.generationHash &&
          (b.documentIds === undefined ||
            (binding.documentIds !== undefined &&
              binding.documentIds.every((id) => b.documentIds!.includes(id)))),
      )
    )
      throw new HoraeError('KNOWLEDGE_SCOPE_DENIED', 'Knowledge is outside the consumer binding');
  }
  validateSources(
    task: Task,
    job: ContextJob,
    reply: Pick<Extract<ManagerReply, { action: 'PROPOSE' }>, 'selection'> &
      Partial<Pick<Extract<ManagerReply, { action: 'PROPOSE' }>, 'summaries'>>,
    current?: ContextBlock[],
  ) {
    const directory = this.sourceDirectory(task, job, current);
    for (const read of job.reads) directory.source(read.blockId, read);
    for (const summary of reply.summaries ?? [])
      for (const id of summary.sourceReads) directory.read(id);
    for (const selected of reply.selection)
      if (selected.kind === 'SOURCE') directory.source(selected.blockId);
  }
  sourceDirectory(task: Task, job: ContextJob, current?: ContextBlock[]) {
    let stages: ReturnType<typeof stageHistory> | undefined;
    return new ContextSourceDirectory(
      job,
      (block) => {
        if (block.kind === 'stage' && !job.consumer.scopeId) {
          // Recheck previously issued directories and pinned proposal dependencies.
          // The manager must have the same grant as ordinary stage recall.
          recallStagePages(
            this.store,
            this.artifacts,
            task,
            [
              {
                stageId: block.blockId.slice('stage:'.length),
                expectedArtifactHash: block.artifactHash,
                offsetBytes: 0,
                maxBytes: 4,
              },
            ],
            (stages ??= stageHistory(this.store, task)),
          );
        }
        this.authorizeSource(task, job, block);
      },
      current,
    );
  }
  private authorizeSource(task: Task, job: ContextJob, block: ContextBlock) {
    if (block.kind === 'procedure')
      new ProcedureAuthority(this.store, this.artifacts).validateReference(
        task,
        job.consumer.scopeId,
        block.artifactHash,
      );
    if (block.knowledge) this.checkKnowledge(task, job, block.knowledge);
    const visual = block.visual;
    if (
      visual &&
      !new ContextDocumentAuthority(this.store, this.artifacts)
        .visible(job)
        .some(
          (r) =>
            r.blockId === block.blockId &&
            r.artifactHash === block.artifactHash &&
            r.originalPdfHash === visual.originalPdfHash &&
            r.pageIndex === visual.pageIndex &&
            r.imageHash === visual.imageHash &&
            r.operationId === visual.producerOperationId &&
            (!visual.collectionId || r.collectionId === visual.collectionId) &&
            (!visual.generationHash || r.generationHash === visual.generationHash) &&
            (!visual.documentId || r.documentId === visual.documentId),
        )
    )
      throw new HoraeError(
        'CONTEXT_VISUAL_SOURCE_CHANGED',
        'Visual source is outside the current document grant',
      );
    if (block.objectId)
      new ObjectAuthority(this.store, this.artifacts).get(
        task,
        job.consumer.scopeId,
        block.objectId,
        block.artifactHash,
      );
    if (['memory', 'project-memory'].includes(block.kind)) {
      const id = block.blockId.slice(block.kind.length + 1);
      const readable =
        block.kind === 'memory'
          ? new TaskMemoryAuthority(this.store, this.artifacts).readable(
              task,
              job.consumer.scopeId,
              id,
              block.artifactHash,
            )
          : new ProjectMemoryAuthority(this.store, this.artifacts).readable(
              task,
              job.consumer.scopeId,
              id,
              block.artifactHash,
            );
      if (!readable)
        throw new HoraeError(
          'CONTEXT_MEMORY_CHANGED',
          'Selected memory changed since this snapshot',
        );
    }
    if (block.kind === 'personal-memory' || block.kind === 'memory-case') {
      const discovery = new MemoryDiscoveryAuthority(this.store, this.artifacts),
        id = block.blockId.slice(block.kind.length + 1);
      if (
        !(block.kind === 'personal-memory'
          ? discovery.readablePersonal(task, id, block.artifactHash)
          : discovery.readableCase(task, job.consumer.scopeId, id, block.artifactHash))
      )
        throw new HoraeError('CONTEXT_MEMORY_CHANGED', 'Memory sharing scope or source changed');
    }
  }
  charge(task: Task, resultBytes: number, scannedBytes: number) {
    const budget = this.store.getRecord<UserToolBudget>('user-tool-budget', task.id);
    if (!budget) return;
    if (
      budget.callsAllocated >= USER_TASK_LIMITS.toolCalls ||
      budget.resultBytesUsed + budget.resultBytesReserved + resultBytes >
        USER_TASK_LIMITS.toolResultBytes ||
      budget.scannedBytesUsed + budget.scannedBytesReserved + scannedBytes >
        USER_TASK_LIMITS.toolScannedBytes
    )
      throw new HoraeError('CONTEXT_TOOL_BUDGET', 'Task read budget is exhausted');
    budget.callsAllocated++;
    budget.resultBytesUsed += resultBytes;
    budget.scannedBytesUsed += scannedBytes;
    this.store.putRecord('user-tool-budget', task.id, budget);
  }
}
