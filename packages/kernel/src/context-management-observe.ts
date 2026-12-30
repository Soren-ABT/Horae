import { learningPolicy } from '../../contracts/src/runtime-learning.js';
import { z } from 'zod';

import {
  canonicalJson,
  HoraeError,
  type Task,
  type ModelExecutionRecord,
} from '../../contracts/src/index.js';
import type { ContextJob } from '../../contracts/src/context-management.js';

import type { ArtifactStore, Store } from '../../storage/src/index.js';

import { HarnessPolicyAuthority } from './harness-policy.js';

import { ContextResearchAuthority } from './context-research.js';

import { ContextRetrievalAuthority } from './context-retrieval.js';
import { ContextDocumentAuthority } from './context-documents.js';
import { ReadingPlanAuthority } from './reading-plan.js';
import {
  contextJobOperation,
  contextJobResultHash,
  findContextJob,
  readContextReply,
} from './context-job-reads.js';

import { ContextManagementState, terminal } from './context-management-state.js';
import { ContextManagementReads } from './context-management-reads.js';
import { ContextManagementPublication } from './context-management-publication.js';
/** Consumes only terminal, current model results and records retry/fallback states. */
export class ContextManagementObservation {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private state: Pick<
      ContextManagementState,
      'isCurrent' | 'finish' | 'limits' | 'charge' | 'put' | 'code'
    >,
    private reader: Pick<ContextManagementReads, 'read'>,
    private publication: Pick<ContextManagementPublication, 'publish'>,
  ) {}
  private lexicalFallback(job: ContextJob, code: string) {
    const read = job.pendingReads?.[0];
    const auxiliary = job.auxiliary;
    if (
      read?.kind !== 'KNOWLEDGE_SEARCH' ||
      read.mode !== 'HYBRID' ||
      !auxiliary ||
      auxiliary.kind === 'PDF_VISION' ||
      auxiliary.metadata.memory
    )
      return false;
    new ContextRetrievalAuthority(this.store, this.artifacts).interrupted(
      auxiliary,
      'FALLBACK',
      code,
    );
    read.mode = 'LEXICAL';
    job.feedback = 'KNOWLEDGE_LEXICAL_FALLBACK:' + code;
    job.operationId = null;
    job.auxiliary = undefined;
    job.state = 'MODEL_READY';
    this.state.put(job);
    return true;
  }
  observe(task: Task, operationId: string, job?: ContextJob) {
    const execution = this.store.getRecord<ModelExecutionRecord>('model-execution', operationId);
    if (
      !job &&
      execution?.operationId === operationId &&
      execution.taskId === task.id &&
      execution.contextJobId
    )
      job = findContextJob(this.store, execution.contextJobId);
    if (!job || job.consumer.taskId !== task.id || job.operationId !== operationId || terminal(job))
      return;
    const issued = contextJobOperation(this.store, job, execution);
    if (!issued) {
      if (job.state !== 'RECOVERY_REQUIRED' || job.reason !== 'CONTEXT_OPERATION_MISMATCH')
        this.state.finish(job, 'RECOVERY_REQUIRED', 'CONTEXT_OPERATION_MISMATCH');
      return;
    }
    const { op } = issued;
    if (!this.state.isCurrent(task, job)) {
      if (job.maintenance) {
        const proposalHash = contextJobResultHash(this.store, job);
        if (proposalHash)
          this.store.putRecord('memory-maintenance-patch', job.id, {
            jobId: job.id,
            proposalHash,
            status: 'RECHECK_REQUIRED',
            reason: 'CONCURRENT_SOURCE_CHANGE',
          });
      }
      this.state.finish(job, 'STALE', 'CONSUMER_CHANGED');
      return;
    }
    if (op.status === 'UNKNOWN') {
      this.state.finish(job, 'RECOVERY_REQUIRED', 'MODEL_OUTCOME_UNKNOWN');
      return;
    }
    if (['ADMITTED', 'DISPATCHED'].includes(op.status)) return;
    const artifact = contextJobResultHash(this.store, job);
    if (op.status !== 'SUCCEEDED' || !artifact) {
      if (op.status === 'FAILED' && this.lexicalFallback(job, 'MODEL_FAILED')) return;
      this.state.finish(job, 'FALLBACK', 'MODEL_FAILED');
      return;
    }
    if (job.auxiliary) {
      try {
        const raw = JSON.parse(this.artifacts.read(artifact).toString('utf8'));
        if (job.auxiliary.kind === 'PDF_VISION') {
          new ContextDocumentAuthority(this.store, this.artifacts).accept(
            job,
            job.auxiliary,
            operationId,
            raw,
            this.state.limits(job),
          );
          new ReadingPlanAuthority(this.store, this.artifacts).deliver(job, operationId);
          this.state.charge(task, Buffer.byteLength(canonicalJson(raw)), 0);
        } else
          new ContextRetrievalAuthority(this.store, this.artifacts).accept(
            job,
            job.auxiliary,
            operationId,
            raw,
          );
        job.auxiliary = undefined;
        job.operationId = null;
        job.state = 'MODEL_READY';
        this.state.put(job);
      } catch (error) {
        if (
          error instanceof HoraeError &&
          /^(EMBEDDING_|SEMANTIC_INDEX_)/.test(error.code) &&
          this.lexicalFallback(job, error.code)
        )
          return;
        this.state.finish(job, 'FALLBACK', this.state.code(error));
      }
      return;
    }
    new ReadingPlanAuthority(this.store, this.artifacts).deliver(job, operationId);
    try {
      const reply = readContextReply(this.artifacts, job, artifact);
      if (reply.action === 'NO_CHANGE') {
        this.state.finish(job, 'NO_CHANGE', reply.reason);
        return;
      }
      if (reply.action === 'READ') {
        const frozenPolicy = new HarnessPolicyAuthority(this.store, this.artifacts).get(
          job.policyHash,
        ).manifest;
        for (const read of reply.reads)
          if (read.kind === 'MEMORY_QUERY' && read.mode === undefined)
            read.mode = learningPolicy(frozenPolicy)?.memoryLearning.query ?? 'LEXICAL';
        if (job.calls >= this.state.limits(job).maxModelCalls)
          throw new HoraeError('EXHAUSTED', 'Final call must publish or keep the current view');
        job.feedback = null;
        const delayed = reply.reads.findIndex(
          (read) =>
            (read.kind === 'KNOWLEDGE_SEARCH' && read.mode === 'HYBRID') ||
            (read.kind === 'MEMORY_QUERY' && read.mode === 'HYBRID') ||
            (read.kind === 'PDF_PAGE' && read.mode === 'VISION'),
        );
        for (const [i, read] of (delayed < 0
          ? reply.reads
          : reply.reads.slice(0, delayed)
        ).entries()) {
          const before = job.reads.length;
          this.reader.read(task, job, read, i === reply.reads.length - 1);
          new ContextResearchAuthority(this.store, this.artifacts).searched(job, read, before);
        }
        if (delayed >= 0) job.pendingReads = reply.reads.slice(delayed);
        job.operationId = null;
        job.state = 'MODEL_READY';
        this.state.put(job);
        return;
      }
      this.publication.publish(task, job, reply, operationId);
    } catch (error) {
      if (job.maintenance && job.proposalHash)
        this.store.putRecord('memory-maintenance-patch', job.id, {
          jobId: job.id,
          proposalHash: job.proposalHash,
          status: 'RECHECK_REQUIRED',
          reason: this.state.code(error),
        });
      job.proposalHash = null;
      job.feedback =
        this.state.code(error) +
        (error instanceof Error ? ': ' + error.message.slice(0, 1500) : '');
      if (
        (error instanceof HoraeError || error instanceof z.ZodError) &&
        job.calls < this.state.limits(job).maxModelCalls
      ) {
        job.operationId = null;
        job.state = 'MODEL_READY';
        this.state.put(job);
      } else this.state.finish(job, 'FALLBACK', job.feedback);
    }
  }
}
