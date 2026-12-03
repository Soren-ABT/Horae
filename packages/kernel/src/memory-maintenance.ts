import { findTaskRun } from './task-run-record.js';
import { learningPolicy } from '../../contracts/src/runtime-learning.js';
import { canonicalJson, type Task, type Operation } from '../../contracts/src/index.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { ContextJob, ContextBlock } from '../../contracts/src/context-management.js';
import type { UserTaskState } from '../../contracts/src/user-task.js';
import type { TaskMemoryEntry } from '../../contracts/src/context-runtime.js';
import type { TaskRuntimeBinding } from '../../contracts/src/runtime.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
import { ModelResourceAuthority } from './model-resources.js';
import { MemoryFeedbackAuthority } from './memory-feedback.js';
import { contextDigest } from './context-candidates.js';
import { estimateReservation } from '../../providers/src/billing.js';
import { foreignSourceAccessChanged, memorySourceChange } from './memory-lineage.js';
import { taskContextJobs } from './context-job-reads.js';

/** Independent durable jobs share the task's already authorized ledger and CONTEXT pool. */
export class MemoryMaintenanceAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  jobs(taskId: string) {
    return taskContextJobs(this.store, taskId, 'maintenance');
  }
  current(task: Task, job: ContextJob) {
    return (
      !!job.maintenance &&
      job.consumer.taskId === task.id &&
      task.status !== 'CANCELLED' &&
      job.authorizationVersion === task.authorizationVersion &&
      job.inputVersion === task.inputVersion &&
      job.contractVersion === task.contractVersion &&
      !foreignSourceAccessChanged(this.store, {
        taskId: task.id,
        sourceBindings: job.blocks.map((b) => ({
          id: b.blockId,
          kind: b.kind,
          artifactHash: b.artifactHash,
          offsetBytes: b.offsetBytes,
          lengthBytes: b.lengthBytes,
          contentHash: b.artifactHash,
          exposure: 'CONTENT',
        })),
      }) &&
      this.store.getRecord<TaskRuntimeBinding>('task-runtime', task.id)?.generation ===
        job.generation &&
      job.maintenance.expectedVersions.every(
        (v) => this.store.getRecord<TaskMemoryEntry>('task-memory', v.id)?.version === v.version,
      )
    );
  }
  next(task: Task, available: number, protectedBudget: number): ContextJob | null {
    const policy = new HarnessPolicyAuthority(this.store, this.artifacts).current(task.id);
    const learning = learningPolicy(policy.manifest);
    if (
      !policy.hash ||
      !learning ||
      learning.memoryLearning.consolidation !== 'EVENT_BOUND' ||
      task.status === 'CANCELLED'
    )
      return null;
    const existing = this.jobs(task.id),
      maxModelCalls = learning.manager.maxModelCalls;
    const interrupted = existing.find(
      (j) =>
        j.state === 'FALLBACK' &&
        ['MANAGEMENT_INTERRUPTED', 'CONTEXT_CONCURRENCY', 'CONTEXT_BUDGET_PROTECTED'].includes(
          j.reason ?? '',
        ) &&
        this.current(task, j) &&
        j.calls < maxModelCalls,
    );
    if (
      interrupted &&
      available >= estimateReservation(interrupted.slot.priceProfile).reserveMicroUsd
    ) {
      interrupted.state = 'MODEL_READY';
      interrupted.reason = null;
      interrupted.operationId = null;
      this.store.putRecord('context-job', interrupted.id, interrupted);
      return interrupted;
    }
    const pending = existing.find((j) =>
      ['QUEUED', 'MODEL_READY', 'MODEL_RUNNING', 'RECOVERY_REQUIRED'].includes(j.state),
    );
    if (pending) return pending;
    const cutoff = Math.max(0, ...existing.map((j) => j.maintenance!.eventCutoff));
    const events = this.store
      .events(task.id, cutoff)
      .filter(
        (e) =>
          [
            'MemoryApplicationsRecorded',
            'TaskAccepted',
            'HumanReviewRecorded',
            'UserWorkspaceReviewed',
            'UserMessageAppended',
            'IntegrationAssembled',
            'ClusterProposalRecorded',
            'TaskMemoryProposed',
            'MemoryTransferFeedbackReceived',
          ].includes(e.type) &&
          !existing.some(
            (j) =>
              j.operationId &&
              (e.payload as { operationId?: string }).operationId === j.operationId,
          ),
      );
    if (!events.length) return null;
    const memories = this.store
      .recordsForTask<TaskMemoryEntry>('task-memory', task.id)
      .filter(
        (m) =>
          m.scopeId === null &&
          m.state === 'ACTIVE' &&
          m.authorizationVersion === task.authorizationVersion &&
          m.contractVersion === task.contractVersion &&
          !foreignSourceAccessChanged(this.store, m) &&
          !memorySourceChange(this.store, this.artifacts, [m.version]),
      );
    if (!memories.length) return null;
    const state = this.store.getRecord<UserTaskState>('user-state', task.id);
    const run = state?.runId ? findTaskRun(this.store, task.id, state.runId) : null;
    const runtime = this.store.getRecord<TaskRuntimeBinding>('task-runtime', task.id);
    if (!run || !runtime) return null;
    let slot;
    try {
      slot = new ModelResourceAuthority(this.store, this.artifacts).route({
        taskId: task.id,
        scopeId: 'memory-maintenance',
        epoch: task.ownerEpoch,
        role: 'CONTEXT',
      }).candidate.slot;
    } catch {
      return null;
    }
    const reserve = estimateReservation(slot.priceProfile).reserveMicroUsd;
    const allocation = Math.min(
      Math.max(0, available - protectedBudget),
      reserve * learning.manager.maxModelCalls,
    );
    if (allocation < reserve) {
      this.store.putRecord('memory-maintenance-pending', task.id, {
        taskId: task.id,
        eventCutoff: events.at(-1)!.seq,
        reason: 'WAITING_BUDGET',
      });
      return null;
    }
    const eventCutoff = events.at(-1)!.seq,
      consumer = { taskId: task.id, runId: run.id, scopeId: null, scopeEpoch: task.ownerEpoch };
    const maintenance = {
      eventCutoff,
      allocation,
      expectedVersions: memories.map((m) => ({ id: m.id, version: m.version })),
      triggerIds: events.map((e) => e.seq),
    };
    const id =
      'memory-maintenance-' + contextDigest([consumer, policy.hash, maintenance]).slice(0, 40);
    const feedbackAuthority = new MemoryFeedbackAuthority(this.store, this.artifacts);
    const feedback = feedbackAuthority.view(task, null, true),
      incoming = feedbackAuthority.incoming(task);
    const observations = this.artifacts.put(canonicalJson({ events, feedback, incoming }));
    if (incoming.length)
      this.store.putRecord('memory-transfer-snapshot', observations.hash, {
        tasks: incoming.map((f) => ({
          taskId: f.consumerTaskId,
          authorizationVersion: this.store.getRecord<Task>('task', f.consumerTaskId)!
            .authorizationVersion,
        })),
      });
    const blocks: ContextBlock[] = memories.map((m) => ({
      blockId: 'memory:' + m.id,
      artifactHash: m.version,
      kind: 'memory',
      label: m.key,
      offsetBytes: 0,
      lengthBytes: this.artifacts.read(m.version).length,
      required: false,
    }));
    blocks.push({
      blockId: 'maintenance-evidence:' + id,
      artifactHash: observations.hash,
      kind: 'maintenance-evidence',
      label: 'Actual applications, failures, integration and corrections',
      offsetBytes: 0,
      lengthBytes: observations.size,
      required: false,
    });
    const packet = {
      rootAuthority: {
        goal: 'Consolidate memory from settled events. Read evidence before updates. Deduplicate identical observation sources, preserve counterexamples and unknown conditions. Propose precise incremental corrections with expectedVersion; archive only default retrieval. A local PASS never overrides failed integration. Keep originals and previous published versions. Do not solve or reopen the task.',
      },
      taskMemory: { entries: [] },
      maintenance,
    };
    const context = {
      prompt: 'BEGIN_TASK_PACKET\n' + canonicalJson(packet) + '\nEND_TASK_PACKET',
      packet,
      manifest: {},
    };
    const contextArtifactHash = this.artifacts.put(canonicalJson(context)).hash;
    const job: ContextJob = {
      id,
      consumer,
      maintenance,
      authorizationVersion: task.authorizationVersion,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      generation: runtime.generation,
      policyHash: policy.hash,
      instructionBundleHash: learning.manager.instructionBundleHash,
      instructionsArtifactHash: learning.manager.instructionBundleHash,
      snapshotHash: contextDigest([contextArtifactHash, maintenance]),
      triggerHash: contextDigest(maintenance),
      contextArtifactHash,
      executionMaxBytes: 65536,
      consumerStateHash: contextDigest(maintenance),
      previousJobId: existing.at(-1)?.id ?? null,
      state: 'QUEUED',
      slot,
      blocks,
      reads: [],
      knowledgeBindings: [],
      calls: 0,
      readCalls: 0,
      readBytes: 0,
      operationId: null,
      proposalHash: null,
      reason: null,
      feedback: null,
    };
    this.store.putRecord('context-job', id, job);
    this.store.putRecord('memory-maintenance-pending', task.id, {
      taskId: task.id,
      eventCutoff,
      jobId: id,
      reason: 'ALLOCATED',
      allocation,
    });
    this.store.appendEvent({
      taskId: task.id,
      type: 'MemoryMaintenanceQueued',
      payload: { jobId: id, eventCutoff, allocation },
    });
    return job;
  }
  remaining(job: ContextJob) {
    const operations = this.store
      .recordsForTask<Operation>('operation', job.consumer.taskId)
      .filter((o) => (o.arguments as { contextJobId?: string }).contextJobId === job.id);
    return (
      job.maintenance!.allocation - operations.reduce((n, o) => n + (o.actualCost ?? o.reserve), 0)
    );
  }
}
