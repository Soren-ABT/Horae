import { learningPolicy, toolSurfacePolicy } from '../../contracts/src/runtime-learning.js';

import { canonicalJson, type Task } from '../../contracts/src/index.js';
import {
  type ManagerReply,
  type ContextBlock,
  type ContextConsumerRef,
  type ContextJob,
} from '../../contracts/src/context-management.js';
import type { KnowledgeBinding } from '../../contracts/src/knowledge.js';

import { type UserTaskState } from '../../contracts/src/user-task.js';
import type { ClusterScope } from '../../contracts/src/cluster.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';

import { managedPolicy } from '../../contracts/src/runtime-learning.js';
import { ModelResourceAuthority } from './model-resources.js';
import { RuntimeAuthority } from './runtime-state.js';

import {
  contextCandidates,
  contextDigest,
  contextParts,
  contextTrigger,
  contextQuestion,
  compileManagedContext,
  type CompiledContext,
} from './context-candidates.js';

import { MemoryDiscoveryAuthority } from './memory-discovery.js';

import { ReadingPlanAuthority } from './reading-plan.js';
import { readContextReply } from './context-job-reads.js';
import { contextConsumerHead } from './context-consumer-history.js';
import { interveneContext } from './evaluation-intervention.js';
import {
  ContextManagementState,
  keyOf,
  terminal,
  type ConsumerState,
} from './context-management-state.js';

type Proposal = Extract<ManagerReply, { action: 'PROPOSE' }>;
type StoredPublication = { job: ContextJob; reply: Proposal } | { reason: string };

/** Selects/revalidates carried sources and enqueues a version-bound management job. */
export class ContextManagementPreparation {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private state: Pick<
      ContextManagementState,
      | 'policy'
      | 'validateSources'
      | 'sourceDirectory'
      | 'isCurrent'
      | 'finish'
      | 'code'
      | 'consumerState'
      | 'limits'
      | 'put'
    >,
  ) {}
  prepare<T extends CompiledContext>(
    task: Task,
    consumer: ContextConsumerRef,
    context: T,
    knowledgeBindings: KnowledgeBinding[],
    maxBytes: number,
  ): { context: T; contextJobId?: string } {
    context = interveneContext(this.store, this.artifacts, task.id, consumer.scopeId, context);
    const policy = this.state.policy(task.id);
    const recipe = policy?.manifest.evaluationRecipe;
    const recipeInstructions: Record<string, string> = {
      STRONG_SINGLE:
        'Continue in one executor. Use actual feedback and improve within the existing total budget.',
      INDEPENDENT_CANDIDATES:
        'Dispatch two independent candidate workers without mutual dependencies. Read their actual outputs and select with the root; no gold or oracle selection. All selection calls count.',
      FIXED_ULTRA:
        'Use a fixed two-worker topology: one solves, one independently checks. Read both actual results and merge before delivery.',
      CONDITIONAL_RULES:
        'Read missing originals, discriminate contested premises, keep coupled work together and delegate independent gaps only. Complete the root task.',
    };
    if (recipe && recipeInstructions[recipe])
      context = { ...context, prompt: recipeInstructions[recipe] + '\n' + context.prompt };
    if (!policy || !managedPolicy(policy.manifest)) return { context };
    const pool = new ModelResourceAuthority(this.store, this.artifacts)
      .snapshot(task.id)
      ?.pools.find((p) => p.role === 'CONTEXT');
    if (!pool?.members.length) return { context };
    const reports = new ReadingPlanAuthority(this.store, this.artifacts).reports(
      consumer,
      task.authorizationVersion,
    );
    if (reports.length) {
      const parts = contextParts(context);
      const packet = { ...parts.packet, documentReadings: reports };
      context = {
        ...context,
        prompt:
          parts.prefix +
          `BEGIN_${parts.marker}_PACKET\n` +
          canonicalJson(packet) +
          `\nEND_${parts.marker}_PACKET` +
          parts.suffix,
        ...('packet' in context ? { packet } : {}),
      };
    }
    const all = contextCandidates(context, this.artifacts),
      key = keyOf(consumer);
    const parts = contextParts(context);
    const frontier = parts.packet.untrustedFrontierProposal ?? parts.packet.frontier;
    const question = contextQuestion(context).query;
    const learning = learningPolicy(policy.manifest)?.memoryLearning ?? null;
    const discover =
      learning?.discovery === 'NEW_PROBLEM' ||
      (learning?.discovery === 'GAP' && (frontier?.unresolved?.length ?? 0) > 0);
    const discovered = discover
      ? new MemoryDiscoveryAuthority(this.store, this.artifacts).discover(
          task,
          consumer.scopeId,
          { query: question.slice(0, 512) || 'Current task', purpose: 'CASE' },
          policy.hash,
        )
      : { cards: [] };
    discovered.cards = discovered.cards.slice(0, learning?.discoveryCards ?? 0);
    const discoveryFingerprint = {
      question: discover ? question : '',
      cards: discovered.cards.map((c) => [c.id, c.version]),
    };
    for (const card of discovered.cards)
      all.push({
        blockId: 'memory-case:' + card.id,
        artifactHash: card.version,
        kind: 'memory-case',
        label: `${card.projectId}: ${card.key} — ${card.summary}`,
        required: false,
        offsetBytes: 0,
        lengthBytes: this.artifacts.read(card.version).length,
      });
    const prior = contextConsumerHead(this.store, this.artifacts, consumer);
    const previous = prior?.state;
    const reuse = toolSurfacePolicy(policy.manifest)?.contextReuse.selection ?? 'INCREMENTAL';
    const selectionEpoch =
      reuse === 'INCREMENTAL'
        ? undefined
        : consumer.scopeId
          ? (this.store.getRecord<ClusterScope>('cluster-scope', consumer.scopeId)
              ?.turnsAllocated ?? 0)
          : (this.store.getRecord<UserTaskState>('user-state', task.id)?.nextTurnOrdinal ?? 0);
    const published =
      prior && (prior.job.state === 'PUBLISHED' ? prior.job : (prior.publication ?? prior.job));
    const publication = published && this.publication(task, published);
    if (prior && published && reuse !== 'REBUILD')
      this.carry(
        task,
        consumer,
        knowledgeBindings,
        prior.state,
        published,
        publication && 'reply' in publication ? publication.reply : undefined,
        all,
      );
    const selected = (previous?.selectedIds ?? [])
      .map((id) => all.find((b) => b.blockId === id))
      .filter((b): b is ContextBlock => !!b);
    const triggerHash = contextDigest({
      ...(selectionEpoch !== undefined ? { selectionEpoch } : {}),
      consumer,
      authorizationVersion: task.authorizationVersion,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      policyHash: policy.hash,
      knowledgeBindings,
      trigger: contextTrigger(context, selected),
      memoryDiscovery: discoveryFingerprint,
      readingPlans: new ReadingPlanAuthority(this.store, this.artifacts).fingerprint(
        consumer,
        task.authorizationVersion,
      ),
      missing: (previous?.selectedIds ?? []).filter(
        (id) => !selected.some((b) => b.blockId === id),
      ),
    });
    if (prior) {
      const reused = this.reuse(
        task,
        consumer,
        context,
        prior.job,
        publication,
        triggerHash,
        maxBytes,
        all,
      );
      if (reused) return reused;
    }
    return this.queue(
      task,
      consumer,
      context,
      knowledgeBindings,
      maxBytes,
      policy,
      previous,
      key,
      selectionEpoch,
      triggerHash,
      discoveryFingerprint,
      all,
    );
  }
  private publication(task: Task, job: ContextJob): StoredPublication | undefined {
    if (job.state !== 'PUBLISHED' || job.authorizationVersion !== task.authorizationVersion) return;
    try {
      if (job.proposalHash) {
        const reply = readContextReply(this.artifacts, job, job.proposalHash);
        if (reply.action === 'PROPOSE') return { job, reply };
      }
      return { reason: 'CONTEXT_INVALID_RESULT' };
    } catch (error) {
      return { reason: this.state.code(error) };
    }
  }

  private carry(
    task: Task,
    consumer: ContextConsumerRef,
    knowledgeBindings: KnowledgeBinding[],
    previous: ConsumerState,
    old: ContextJob,
    proposal: Proposal | undefined,
    all: ContextBlock[],
  ) {
    const directory = this.state.sourceDirectory(
      task,
      { ...old, consumer, knowledgeBindings },
      all,
    );
    const included = new Set(all.map((block) => block.blockId));
    const add = (block: ContextBlock) => {
      if (included.has(block.blockId)) return;
      included.add(block.blockId);
      all.push(block);
      for (const parent of block.derivedFrom ?? []) add(directory.source(parent.id, parent));
    };
    for (const summary of proposal?.summaries ?? []) {
      let reads;
      try {
        reads = summary.sourceReads.map((id) => directory.read(id));
      } catch {
        continue;
      }
      const artifact = this.artifacts.put(summary.body);
      const soleRead = reads.length === 1 ? reads[0] : undefined;
      if (soleRead) {
        const original = directory.source(soleRead.blockId, soleRead);
        if (
          original.kind === 'summary' &&
          original.artifactHash === artifact.hash &&
          original.offsetBytes === soleRead.offsetBytes &&
          original.lengthBytes === soleRead.lengthBytes
        ) {
          add(original);
          continue;
        }
      }
      const derivedFrom = reads.map((read) => ({
        id: read.blockId,
        artifactHash: read.artifactHash,
        offsetBytes: read.offsetBytes,
        lengthBytes: read.lengthBytes,
      }));
      add({
        blockId: 'summary:' + contextDigest([artifact.hash, derivedFrom]),
        artifactHash: artifact.hash,
        kind: 'summary',
        label: summary.summaryId,
        offsetBytes: 0,
        lengthBytes: artifact.size,
        required: false,
        derivedFrom,
      });
    }
    if (!this.state.isCurrent(task, old)) return;
    for (const id of previous.selectedIds) {
      if (included.has(id)) continue;
      try {
        const block = directory.source(id);
        if (block.kind !== 'memory' && block.kind !== 'project-memory') add(block);
      } catch {
        // A previous selection can lose its grant or its original reading range.
      }
    }
  }

  private reuse<T extends CompiledContext>(
    task: Task,
    consumer: ContextConsumerRef,
    context: T,
    old: ContextJob,
    publication: StoredPublication | undefined,
    triggerHash: string,
    maxBytes: number,
    current: ContextBlock[],
  ): { context: T; contextJobId?: string } | undefined {
    if (
      old.triggerHash === triggerHash &&
      this.state.isCurrent(task, old) &&
      !['STALE', 'CANCELLED'].includes(old.state) &&
      !(
        terminal(old) &&
        new ReadingPlanAuthority(this.store, this.artifacts)
          .list(consumer, task.authorizationVersion)
          .some((p) => p.state === 'ACTIVE')
      )
    ) {
      if (!terminal(old)) return { context, contextJobId: old.id };
      if ((old.state === 'PUBLISHED' || old.state === 'NO_CHANGE') && publication) {
        if ('reason' in publication) {
          this.state.finish(old, 'FALLBACK', publication.reason);
        } else {
          try {
            const { job, reply } = publication;
            this.state.validateSources(task, job, reply, current);
            return {
              context: compileManagedContext(context, job, reply, this.artifacts, maxBytes),
            };
          } catch (error) {
            this.state.finish(old, 'FALLBACK', this.state.code(error));
          }
        }
      }
      return { context };
    }
    if (!terminal(old)) this.state.finish(old, 'STALE', 'CONSUMER_CHANGED');
  }
  private queue<T extends CompiledContext>(
    task: Task,
    consumer: ContextConsumerRef,
    context: T,
    knowledgeBindings: KnowledgeBinding[],
    maxBytes: number,
    policy: NonNullable<ReturnType<ContextManagementState['policy']>>,
    previous: ConsumerState | undefined,
    key: string,
    selectionEpoch: number | undefined,
    triggerHash: string,
    discoveryFingerprint: NonNullable<ContextJob['discoveryFingerprint']>,
    all: ContextBlock[],
  ): { context: T; contextJobId?: string } {
    const resources = new ModelResourceAuthority(this.store, this.artifacts);
    let slot;
    try {
      slot = resources.route({
        taskId: task.id,
        scopeId: `context:${consumer.scopeId ?? 'root'}:${consumer.runId}`,
        epoch: consumer.scopeEpoch,
        role: 'CONTEXT',
      }).candidate.slot;
    } catch (error) {
      this.store.appendEvent({
        taskId: task.id,
        type: 'ContextManagementUnavailable',
        payload: { reason: this.state.code(error) },
      });
      return { context };
    }
    const contextArtifactHash = this.artifacts.put(canonicalJson(context)).hash;
    const body = {
      ...(selectionEpoch !== undefined ? { selectionEpoch } : {}),
      consumer,
      authorizationVersion: task.authorizationVersion,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      generation: new RuntimeAuthority(this.store, this.artifacts).binding(task.id)!.generation,
      policyHash: policy.hash!,
      instructionBundleHash: policy.manifest.manager.instructionBundleHash,
      instructionsArtifactHash: policy.manifest.manager.instructionBundleHash,
      triggerHash,
      contextArtifactHash,
      knowledgeBindings,
      executionMaxBytes: maxBytes,
      consumerStateHash: this.state.consumerState(task.id, consumer.scopeId),
      previousJobId: previous?.jobId ?? null,
    };
    const snapshotHash = contextDigest(body),
      id = `context-${snapshotHash.slice(0, 48)}`;
    const job: ContextJob = {
      ...body,
      discoveryFingerprint,
      id,
      snapshotHash,
      slot,
      blocks: all,
      reads: [],
      calls: 0,
      readCalls: 0,
      readBytes: 0,
      operationId: null,
      proposalHash: null,
      reason: null,
      feedback: null,
      state: 'QUEUED',
    };
    new ReadingPlanAuthority(this.store, this.artifacts).prepare(job, this.state.limits(job));
    this.state.put(job);
    this.store.putRecord('context-consumer', key, {
      ...previous,
      jobId: id,
      triggerHash,
      selectedIds: previous?.selectedIds ?? [],
      rebase: previous?.rebase ?? 0,
    } satisfies ConsumerState);
    this.store.appendEvent({
      taskId: task.id,
      type: 'ContextManagementQueued',
      payload: { jobId: id, consumer },
    });
    return { context, contextJobId: id };
  }
}
