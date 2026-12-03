import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import { type ContextJob } from '../../contracts/src/context-management.js';

import type { ArtifactStore, Store } from '../../storage/src/index.js';

import { TaskMemoryAuthority } from './context-runtime.js';
import { ProjectMemoryAuthority } from './project-memory.js';

import { ProcedureAuthority } from './procedure-state.js';

import {
  contextDigest,
  contextTrigger,
  compileManagedContext,
  type CompiledContext,
} from './context-candidates.js';

import { ContextReadingAuthority } from './context-reading.js';
import { ContextResearchAuthority } from './context-research.js';

import { ReadingPlanAuthority } from './reading-plan.js';

import { ContextManagementState, keyOf } from './context-management-state.js';
import { applyConsumerCompaction, contextConsumerHead } from './context-consumer-history.js';
type Proposal = Extract<
  import('../../contracts/src/context-management.js').ManagerReply,
  { action: 'PROPOSE' }
>;
/** Validates a proposal before atomically publishing selection, memory and evidence receipts. */
export class ContextManagementPublication {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private state: Pick<ContextManagementState, 'validateSources' | 'finish'>,
  ) {}
  publish(task: Task, job: ContextJob, reply: Proposal, operationId: string) {
    for (const summary of reply.summaries) {
      if (summary.sourceReads.some((id) => !job.reads.some((read) => read.id === id)))
        throw new HoraeError('SOURCE_NOT_LOADED', 'Summary cites an unread source');
      if (
        summary.exactBlockIds.some(
          (id) =>
            !job.blocks.some((b) => b.blockId === id && b.required) &&
            !reply.selection.some(
              (s) => s.kind === 'SOURCE' && s.blockId === id && s.representation === 'ORIGINAL',
            ),
        )
      )
        throw new HoraeError(
          'CONTEXT_EXACT_SOURCE_MISSING',
          'Exact content must remain in the selected view',
        );
    }
    if (
      reply.compaction.mode !== 'KEEP' &&
      reply.compaction.restoreBlockIds.some((id) => !job.blocks.some((b) => b.blockId === id))
    )
      throw new HoraeError('CONTEXT_SOURCE_UNKNOWN', 'Recovery source is outside this scope');
    if (
      reply.compaction.mode === 'CLEAR' &&
      reply.compaction.blockIds.some(
        (id) =>
          !job.blocks.some((b) => b.blockId === id && !b.required) ||
          reply.selection.some(
            (s) => s.kind === 'SOURCE' && s.blockId === id && s.representation !== 'REFERENCE',
          ),
      )
    )
      throw new HoraeError(
        'CONTEXT_CLEAR_REQUIRED',
        'CLEAR can retire only unselected optional sources',
      );
    const base = JSON.parse(
      this.artifacts.read(job.contextArtifactHash).toString('utf8'),
    ) as CompiledContext;
    this.state.validateSources(task, job, reply);
    const compiled = compileManagedContext(base, job, reply, this.artifacts, job.executionMaxBytes);
    this.store.transaction(() => this.commit(task, job, reply, operationId, base, compiled));
  }
  private commit(
    task: Task,
    job: ContextJob,
    reply: Proposal,
    operationId: string,
    base: CompiledContext,
    compiled: CompiledContext,
  ) {
    job.proposalHash = this.artifacts.put(canonicalJson(reply)).hash;
    const procedureReceipts = reply.procedureProposals?.length
      ? new ProcedureAuthority(this.store, this.artifacts).propose(
          task,
          job.consumer.scopeId,
          operationId,
          reply.procedureProposals,
        )
      : [];
    const receipts = new TaskMemoryAuthority(this.store, this.artifacts).apply(
      task,
      job.consumer.scopeId,
      operationId,
      reply.memoryUpdates,
    );
    if (
      job.maintenance &&
      (receipts as Array<{ status: string }>).some(
        (r) => r.status !== 'COMMITTED' && r.status !== 'RETRIEVAL_UPDATED',
      )
    )
      this.store.putRecord('memory-maintenance-patch', job.id, {
        jobId: job.id,
        proposalHash: job.proposalHash,
        status: 'RECHECK_REQUIRED',
        receipts,
      });
    const readingReceipts = new ContextReadingAuthority(this.store).analyze(
      operationId,
      reply.readingAnalyses ?? [],
    );
    const plans = new ReadingPlanAuthority(this.store, this.artifacts);
    for (const action of reply.readingPlans ?? []) plans.start(task, job, action);
    const unitAnalysisReceipts = plans.analyze(job, operationId, reply.unitAnalyses ?? []);
    const experienceReceipts = new ProjectMemoryAuthority(this.store, this.artifacts).apply(
      task,
      job.consumer.scopeId,
      operationId,
      reply.experienceProposals ?? [],
    );
    new ContextResearchAuthority(this.store, this.artifacts).publish(job, reply, operationId);
    const viewHash = this.artifacts.put(canonicalJson(compiled)).hash;
    this.store.putRecord('context-publication', job.id, {
      jobId: job.id,
      proposalHash: job.proposalHash,
      viewHash,
      memoryReceipts: receipts,
      procedureReceipts,
      readingReceipts,
      unitAnalysisReceipts,
      experienceReceipts,
      compaction: reply.compaction,
      summaries: reply.summaries.map((s) => ({
        id: s.summaryId,
        hash: this.artifacts.put(s.body).hash,
        sourceReads: s.sourceReads,
      })),
    });
    this.store.putRecord('context-selection', viewHash, {
      jobId: job.id,
      snapshotHash: job.snapshotHash,
      proposalHash: job.proposalHash,
      budget: compiled.manifest?.contextBudget ?? null,
      omitted: compiled.manifest?.omittedManagedBlockIds ?? [],
    });
    if (job.maintenance) {
      this.store.appendEvent({
        taskId: task.id,
        type: 'MemoryMaintenanceCompleted',
        payload: {
          jobId: job.id,
          eventCutoff: job.maintenance.eventCutoff,
          receipts,
          proposalHash: job.proposalHash,
        },
      });
      this.state.finish(job, 'PUBLISHED');
      return;
    }
    this.publishConsumer(task, job, reply, base);
  }
  private publishConsumer(task: Task, job: ContextJob, reply: Proposal, base: CompiledContext) {
    const current = contextConsumerHead(this.store, this.artifacts, job.consumer);
    if (current?.job.id !== job.id)
      throw new HoraeError(
        'CONTEXT_JOB_STALE',
        'The consumer has moved to a different context job.',
      );
    const state = current.state;
    state.publicationJobId = job.id;
    state.selectedIds = reply.selection.filter((s) => s.kind === 'SOURCE').map((s) => s.blockId);
    const selected = state.selectedIds
      .map((id) => job.blocks.find((b) => b.blockId === id)!)
      .filter(Boolean);
    job.triggerHash = contextDigest({
      ...(job.selectionEpoch !== undefined ? { selectionEpoch: job.selectionEpoch } : {}),
      consumer: job.consumer,
      authorizationVersion: task.authorizationVersion,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      policyHash: job.policyHash,
      knowledgeBindings: job.knowledgeBindings,
      trigger: contextTrigger(base, selected),
      memoryDiscovery: job.discoveryFingerprint ?? { question: '', cards: [] },
      readingPlans: new ReadingPlanAuthority(this.store, this.artifacts).fingerprint(
        job.consumer,
        task.authorizationVersion,
      ),
      missing: [],
    });
    state.triggerHash = job.triggerHash;
    applyConsumerCompaction(state, job, reply.compaction);
    this.store.putRecord('context-consumer', keyOf(job.consumer), state);
    this.state.finish(job, 'PUBLISHED');
  }
}
