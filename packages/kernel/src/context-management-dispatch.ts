import { learningPolicy } from '../../contracts/src/runtime-learning.js';
import { z } from 'zod';

import {
  canonicalJson,
  HoraeError,
  type Task,
  type ModelExecutionRecord,
} from '../../contracts/src/index.js';
import {
  ManagerReplySchema,
  type ContextBlock,
  type ContextJob,
  type ContextNextResult,
} from '../../contracts/src/context-management.js';

import type { ArtifactStore, Store } from '../../storage/src/index.js';

import { HarnessPolicyAuthority } from './harness-policy.js';

import { RuntimeContextAuthority } from './context-runtime.js';

import { contextDigest, contextParts, type CompiledContext } from './context-candidates.js';
import { modelTurnOperationId } from './model-turn-identity.js';
import { estimateModelInput } from '../../providers/src/input-meter.js';
import { ContextReadingAuthority } from './context-reading.js';
import { ContextResearchAuthority } from './context-research.js';

import { MemoryQueryAuthority } from './memory-query.js';

import { ContextRetrievalAuthority } from './context-retrieval.js';
import { ContextDocumentAuthority } from './context-documents.js';
import { ReadingPlanAuthority } from './reading-plan.js';
import { contextJobOperation, contextJobResultHash } from './context-job-reads.js';

import {
  ContextManagementState,
  terminal,
  type ContextPreparation,
} from './context-management-state.js';
import type { ContextManagementReads } from './context-management-reads.js';
import { agentMdPacket, taskAgentMd, projectedAgentMdManifest } from './agent-md-context.js';
import { agentMdHash } from './agent-md-parser.js';
import { managerJobGuides } from './context-manager-instructions.js';
/** Owns management call issuance and pending read advancement, never external effects. */
export class ContextManagementDispatch {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private state: Pick<
      ContextManagementState,
      'get' | 'isCurrent' | 'finish' | 'limits' | 'checkKnowledge' | 'put' | 'code'
    >,
    private reader: Pick<ContextManagementReads, 'read'>,
    private observe: (task: Task, operationId: string, job: ContextJob) => void,
  ) {}
  next(
    task: Task,
    id: string,
    prepare: (input: ContextPreparation) => ModelExecutionRecord,
  ): ContextNextResult {
    const job = this.state.get(id);
    if (job.maintenance && terminal(job)) return { job, execution: null };
    if (!this.state.isCurrent(task, job)) {
      if (job.maintenance && job.operationId) {
        const proposalHash =
          contextJobOperation(this.store, job) && contextJobResultHash(this.store, job);
        if (proposalHash)
          this.store.putRecord('memory-maintenance-patch', job.id, {
            jobId: job.id,
            proposalHash,
            status: 'RECHECK_REQUIRED',
            reason: 'CONCURRENT_SOURCE_CHANGE',
          });
      }
      this.state.finish(
        job,
        task.status === 'CANCELLED' ? 'CANCELLED' : 'STALE',
        'CONSUMER_CHANGED',
      );
      return { job, execution: null };
    }
    if (terminal(job) || job.state === 'RECOVERY_REQUIRED') return { job, execution: null };
    if (job.operationId) {
      const issued = contextJobOperation(this.store, job);
      if (!issued) {
        this.state.finish(job, 'RECOVERY_REQUIRED', 'CONTEXT_OPERATION_MISMATCH');
        return { job, execution: null };
      }
      if (issued.op.status === 'ADMITTED') return { job, execution: issued.execution };
      if (issued.op.status === 'DISPATCHED') return { job, execution: null };
      if (issued.op.status === 'UNKNOWN') {
        this.state.finish(job, 'RECOVERY_REQUIRED', 'MODEL_OUTCOME_UNKNOWN');
        return { job, execution: null };
      }
      this.observe(task, job.operationId, job);
      return { job: this.state.get(id), execution: null };
    }
    if (job.pendingReads?.length) {
      const pending = this.pending(task, job, prepare);
      if (pending) return pending;
    }
    const limits = this.state.limits(job);
    if (job.calls >= limits.maxModelCalls) {
      this.state.finish(job, 'FALLBACK', 'EXHAUSTED');
      return { job, execution: null };
    }
    return this.issue(task, job, prepare);
  }
  private pending(
    task: Task,
    job: ContextJob,
    prepare: (input: ContextPreparation) => ModelExecutionRecord,
  ): ContextNextResult | undefined {
    const pendingReads = job.pendingReads!;
    try {
      const pending = pendingReads[0]!;
      const limits = this.state.limits(job);
      if (job.readCalls >= limits.maxReadCalls || job.readBytes >= limits.maxReadBytes)
        throw new HoraeError('CONTEXT_READ_LIMIT', 'Management read budget reached');
      if (pending.kind === 'MEMORY_QUERY' && pending.mode === 'HYBRID') {
        const auxiliary = new MemoryQueryAuthority(this.store, this.artifacts).prepare(
          task,
          job,
          pending,
        );
        if (auxiliary) {
          job.auxiliary = auxiliary;
          return this.issueAuxiliary(job, prepare);
        }
      }
      if (pending.kind === 'KNOWLEDGE_SEARCH' && pending.mode === 'HYBRID') {
        const bindings = job.knowledgeBindings.filter(
          (b) => !pending.collectionId || b.collectionId === pending.collectionId,
        );
        if (bindings.length !== 1)
          throw new HoraeError('KNOWLEDGE_TARGET_REQUIRED', 'Select one authorized collection');
        this.state.checkKnowledge(task, job, bindings[0]!);
        const auxiliary = new ContextRetrievalAuthority(this.store, this.artifacts).prepare(
          task,
          job,
          bindings[0]!,
          pending,
        );
        if (auxiliary) {
          job.auxiliary = auxiliary;
          return this.issueAuxiliary(job, prepare);
        }
      }
      if (pending.kind === 'PDF_PAGE' && pending.mode === 'VISION') {
        const binding = job.knowledgeBindings.find((b) => b.collectionId === pending.collectionId);
        if (!binding)
          throw new HoraeError('KNOWLEDGE_TARGET_REQUIRED', 'Select an issued collection');
        this.state.checkKnowledge(task, job, binding);
        const next = new ContextDocumentAuthority(this.store, this.artifacts).prepare(
          task,
          job,
          pending,
          limits,
        );
        if (next.render) {
          job.pendingRender = next.render;
          this.state.put(job);
          return { job, execution: null, render: next.render };
        }
        job.auxiliary = next.auxiliary!;
        return this.issueAuxiliary(job, prepare);
      }
      const before = job.reads.length;
      this.reader.read(task, job, pending, pendingReads.length === 1);
      new ContextResearchAuthority(this.store, this.artifacts).searched(job, pending, before);
      pendingReads.shift();
      job.state = 'MODEL_READY';
      this.state.put(job);
      return { job, execution: null };
    } catch (error) {
      job.feedback = this.state.code(error);
      if (
        (pendingReads[0]?.kind === 'KNOWLEDGE_SEARCH' ||
          pendingReads[0]?.kind === 'MEMORY_QUERY') &&
        pendingReads[0].mode === 'HYBRID'
      ) {
        if (pendingReads[0].kind === 'KNOWLEDGE_SEARCH') {
          if (job.auxiliary)
            new ContextRetrievalAuthority(this.store, this.artifacts).interrupted(
              job.auxiliary,
              'FALLBACK',
              job.feedback,
            );
          job.feedback = 'KNOWLEDGE_LEXICAL_FALLBACK:' + job.feedback;
        }
        pendingReads[0].mode = 'LEXICAL';
        job.auxiliary = undefined;
        this.state.put(job);
        return { job, execution: null };
      }
      pendingReads.shift();
      this.state.put(job);
    }
  }
  private issue(
    task: Task,
    job: ContextJob,
    prepare: (input: ContextPreparation) => ModelExecutionRecord,
  ): ContextNextResult {
    const limits = this.state.limits(job);
    try {
      const { payload, prompt, guides, agentMd, maxOutputTokens } = new ContextManagerPacket(
        this.store,
        this.artifacts,
      ).project(task, job, limits);
      const contextArtifactHash = this.artifacts.put(
        canonicalJson({
          prompt,
          packet: payload,
          manifest: {
            agentMd: projectedAgentMdManifest(agentMd, payload.agentMd),
            managerGuides: guides.map((f) => ({
              name: f.name,
              hash: agentMdHash(f.content),
              bytes: Buffer.byteLength(f.content),
            })),
          },
        }),
      ).hash;
      const turnKey = `context-${job.id.slice(8)}-${job.calls + 1}`;
      const operationId = modelTurnOperationId(task, turnKey);
      const execution = prepare({
        job,
        operationId,
        turnKey,
        contextArtifactHash,
        prompt,
        maxOutputTokens,
      });
      new RuntimeContextAuthority(this.store, this.artifacts).issue({
        task,
        scopeId: job.consumer.scopeId,
        operationId,
        turnId: turnKey,
        contextArtifactHash,
        request: execution.request,
        inputCeiling: job.slot.priceProfile.inputTokenCeiling,
        consumerKey: `context:${job.id}`,
      });
      job.operationId = operationId;
      job.calls++;
      job.state = 'MODEL_RUNNING';
      this.state.put(job);
      return { job, execution };
    } catch (error) {
      job.feedback = error instanceof Error ? error.message.slice(0, 2048) : this.state.code(error);
      this.state.finish(job, 'FALLBACK', this.state.code(error));
      return { job, execution: null };
    }
  }
  private issueAuxiliary(
    job: ContextJob,
    prepare: (input: ContextPreparation) => ModelExecutionRecord,
  ): ContextNextResult {
    const auxiliary = job.auxiliary!;
    const turnKey = 'context-aux-' + auxiliary.id.slice(0, 48);
    const operationId = 'model-' + contextDigest([job.id, turnKey]);
    const contextArtifactHash = this.artifacts.put(
      canonicalJson({ prompt: auxiliary.request.prompt, packet: {}, manifest: {} }),
    ).hash;
    if (
      estimateModelInput(auxiliary.request).inputTokens + auxiliary.request.maxOutputTokens >
      auxiliary.slot.priceProfile.inputTokenCeiling
    )
      throw new HoraeError('CONTEXT_AUXILIARY_CAPACITY', 'Auxiliary input exceeds model capacity');
    const execution = prepare({
      job,
      slot: auxiliary.slot,
      request: auxiliary.request,
      operationId,
      turnKey,
      contextArtifactHash,
      prompt: auxiliary.request.prompt,
      maxOutputTokens: auxiliary.request.maxOutputTokens,
    });
    new ContextRetrievalAuthority(this.store, this.artifacts).issued(auxiliary, operationId);
    job.operationId = operationId;
    job.auxiliaryCalls = (job.auxiliaryCalls ?? 0) + 1;
    job.state = 'MODEL_RUNNING';
    this.state.put(job);
    return { job, execution };
  }
}

/** The optional search context must fit exactly the packet that dispatch would issue. */
export class ContextManagerPacket {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  private managerInputs(task: Task, job: ContextJob) {
    const files = JSON.parse(
      this.artifacts.read(job.instructionsArtifactHash).toString('utf8'),
    ) as Array<{ name: string; content: string }>;
    const context = JSON.parse(
      this.artifacts.read(job.contextArtifactHash).toString('utf8'),
    ) as CompiledContext;
    const { packet } = contextParts(context);
    const agentMd = taskAgentMd(
      this.store,
      this.artifacts,
      task.id,
      {
        role: 'context',
        mode: task.mode,
        tools: [],
        paths: [],
        question:
          packet.userSupplements?.at(-1) ??
          packet.messages?.filter((m: { role: string }) => m.role === 'user').at(-1)?.text ??
          packet.rootAuthority?.goal ??
          '',
      },
      job.consumer.runId,
    );
    return { files, context, packet, agentMd };
  }
  project(task: Task, job: ContextJob, limits: ReturnType<ContextManagementState['limits']>) {
    const { files, context, packet, agentMd } = this.managerInputs(task, job);
    const directory: ContextBlock[] = [];
    for (const block of [...job.blocks].sort((a, b) => Number(b.required) - Number(a.required))) {
      if (directory.length >= limits.maxCandidateCount) break;
      if (Buffer.byteLength(canonicalJson([...directory, block])) > limits.maxCandidateBytes) break;
      directory.push(block);
    }
    const payload = {
      version: 1,
      agentMd: agentMdPacket(agentMd),
      jobId: job.id,
      snapshotHash: job.snapshotHash,
      consumer: job.consumer,
      rootAuthority: packet.rootAuthority ?? null,
      userMessages: (packet.messages ?? []).filter((x: any) => x.role === 'user'),
      userSupplements: packet.userSupplements ?? [],
      local: packet.local ?? null,
      frontier: packet.untrustedFrontierProposal ?? packet.frontier ?? null,
      candidates: directory,
      totalCandidates: job.blocks.length,
      knowledgeBindings: job.knowledgeBindings,
      loadedSources: job.reads,
      feedback: job.feedback,
      sequentialReading: new ReadingPlanAuthority(this.store, this.artifacts).packet(job),
      evidenceGaps: new ContextResearchAuthority(this.store, this.artifacts).gaps(job),
      readingProgress: new ContextReadingAuthority(this.store).progress(
        task.id,
        job.consumer.runId,
        job.consumer.scopeId,
        task.authorizationVersion,
      ),
      memoryLearning: job.maintenance ?? null,
      budget: {
        modelCallsRemaining: limits.maxModelCalls - job.calls,
        readCallsRemaining: limits.maxReadCalls - job.readCalls,
        readBytesRemaining: limits.maxReadBytes - job.readBytes,
      },
      responseSchema: JSON.parse(
        JSON.stringify(z.toJSONSchema(ManagerReplySchema, { io: 'input', unrepresentable: 'any' })),
      ),
    };
    const guides = managerJobGuides(files, {
      retrieval: !!(
        job.knowledgeBindings.length ||
        job.reads.length ||
        payload.sequentialReading.length ||
        payload.evidenceGaps.length
      ),
      memory: !!(
        job.maintenance ||
        job.blocks.some((b) => ['memory', 'project-memory', 'memory-case'].includes(b.kind))
      ),
      compaction: !!(
        context.manifest?.omittedMessageIds?.length ||
        context.manifest?.omittedToolRequestIds?.length ||
        Buffer.byteLength(context.prompt) >= job.executionMaxBytes * 0.75
      ),
      maintenance: !!job.maintenance,
    });
    const prompt =
      guides.map((f) => `# ${f.name}\n${f.content}`).join('\n\n') +
      (() => {
        const policy = new HarnessPolicyAuthority(this.store, this.artifacts).get(
          job.policyHash,
        ).manifest;
        const learning = learningPolicy(policy);
        return learning
          ? '\n' +
              this.artifacts.read(learning.memoryLearning.instructionBundleHash).toString('utf8')
          : '';
      })() +
      '\nBEGIN_CONTEXT_PACKET\n' +
      canonicalJson(payload) +
      '\nEND_CONTEXT_PACKET';
    const maxOutputTokens = Math.min(4096, job.slot.maxOutputTokens);
    if (
      estimateModelInput({ prompt, maxOutputTokens }).inputTokens + maxOutputTokens >
      job.slot.priceProfile.inputTokenCeiling
    )
      throw new HoraeError(
        'CONTEXT_MANAGER_CAPACITY',
        'Management inputs exceed the selected model capacity',
      );
    return { payload, prompt, guides, agentMd, maxOutputTokens };
  }
}
