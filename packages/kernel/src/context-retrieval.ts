import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import type {
  ContextJob,
  ContextAuxiliary,
  ManagerRead,
} from '../../contracts/src/context-management.js';
import type { KnowledgeBinding, KnowledgeRanking } from '../../contracts/src/knowledge.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { KnowledgeCorpus } from '../../knowledge/src/corpus.js';
import { hybridSearch, sourceReader } from './context-hybrid-search.js';
import { FUSION_VERSION } from '../../knowledge/src/hybrid-ranking.js';
import {
  plannedCalls,
  batchSizeFor,
  readVector,
  acceptVectors,
  nextPlanBatch,
  preparePlan,
  publishVectors,
  semanticScores,
  VECTOR_INDEX_VERSION,
  type SemanticIndex,
} from './context-vector-index.js';
import {
  BLOCK_INDEX_VERSION,
  CHUNKER_VERSION,
  PREVIOUS_BLOCK_INDEX_VERSION,
  lexicalTokens,
} from '../../knowledge/src/text-blocks.js';
import { ModelResourceAuthority } from './model-resources.js';
import { MemoryQueryAuthority } from './memory-query.js';
import { KnowledgeAuthority, knowledgeRanking } from './knowledge-state.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
import { toolSurfacePolicy } from '../../contracts/src/runtime-learning.js';

const digest = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
type Search = Extract<ManagerRead, { kind: 'KNOWLEDGE_SEARCH' }>;
// A hash determines the writer format. This bounded cache contains no grants,
// source text, identifiers of individual documents or query results.
const indexedGenerations = new Map<string, { indexed: boolean; legacy: boolean }>();

function checkCallBudget(task: Task, remaining: number) {
  if (task.budgetUnit === 'modelCalls' && remaining + 2 > task.budgetLimit - task.spent)
    throw new HoraeError(
      'SEMANTIC_INDEX_BUDGET',
      'The remaining call budget cannot complete indexing',
    );
}
export function normalizeVector(vector: number[], dimension: number) {
  if (
    !Array.isArray(vector) ||
    vector.length !== dimension ||
    vector.some((v) => !Number.isFinite(v))
  )
    throw new HoraeError('EMBEDDING_VECTOR_INVALID', 'Embedding dimensions or values differ');
  const norm = Math.hypot(...vector);
  if (!Number.isFinite(norm) || norm === 0)
    throw new HoraeError('EMBEDDING_VECTOR_INVALID', 'Embedding norm must be positive');
  return vector.map((v) => v / norm);
}
export class ContextRetrievalAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  issued(auxiliary: ContextAuxiliary, operationId: string) {
    if (auxiliary.kind !== 'EMBED_INDEX') return;
    const index = this.store.getRecord<SemanticIndex>(
      'context-semantic-index',
      auxiliary.metadata.indexId,
    )!;
    if (!index.calls.includes(operationId)) index.calls.push(operationId);
    this.store.putRecord('context-semantic-index', index.id, index);
  }
  interrupted(auxiliary: ContextAuxiliary, state: string, reason: string | null) {
    if (auxiliary.kind !== 'EMBED_INDEX') return;
    const index = this.store.getRecord<SemanticIndex>(
      'context-semantic-index',
      auxiliary.metadata.indexId,
    );
    if (!index || index.status === 'READY') return;
    index.status =
      state === 'RECOVERY_REQUIRED'
        ? 'WAITING_RECOVERY'
        : state === 'STALE'
          ? 'INTERRUPTED'
          : 'FAILED';
    index.reason = reason;
    index.elapsedMs = Date.now() - index.startedAt;
    this.store.putRecord('context-semantic-index', index.id, index);
  }
  private corpus(binding: KnowledgeBinding, ranking: KnowledgeRanking) {
    return new KnowledgeCorpus(
      this.artifacts.directory,
      binding.generationHash,
      binding.documentIds,
      ranking,
    );
  }
  private identity(job: ContextJob, binding: KnowledgeBinding, query: string) {
    return digest([
      job.consumer.taskId,
      job.consumer.scopeId,
      job.authorizationVersion,
      binding,
      CHUNKER_VERSION,
      VECTOR_INDEX_VERSION,
      query,
    ]);
  }
  private hybridLookup(
    job: ContextJob,
    binding: KnowledgeBinding,
    search: Search,
    ranking: KnowledgeRanking,
  ) {
    return digest([2, FUSION_VERSION, job.id, binding, search, ranking]);
  }
  private queryVectorKey(
    job: ContextJob,
    binding: KnowledgeBinding,
    search: Search,
    indexId: string,
  ) {
    // Changing a ranker cannot invalidate model output. Only the per-job
    // lookup includes the ranking. A fresh read still reruns both scorers.
    return digest(['query-vector-v2', this.identity(job, binding, search.query), indexId]);
  }
  private assertBinding(job: ContextJob, binding: KnowledgeBinding) {
    const current = this.store.getRecord<Task>('task', job.consumer.taskId);
    const runtime = this.store.getRecord<{ generation: number }>(
      'task-runtime',
      job.consumer.taskId,
    );
    const scope = job.consumer.scopeId
      ? this.store.getRecord<{ taskId: string; epoch: number }>(
          'cluster-scope',
          job.consumer.scopeId,
        )
      : null;
    if (
      current?.authorizationVersion !== job.authorizationVersion ||
      runtime?.generation !== job.generation ||
      (job.consumer.scopeId !== null &&
        (!scope ||
          scope.taskId !== job.consumer.taskId ||
          scope.epoch !== job.consumer.scopeEpoch)) ||
      !new KnowledgeAuthority(this.store, this.artifacts).bindingAuthorized(
        job.consumer.taskId,
        binding,
      ) ||
      !job.knowledgeBindings.some(
        (b) =>
          b.collectionId === binding.collectionId &&
          b.generationHash === binding.generationHash &&
          (b.documentIds === undefined ||
            (binding.documentIds !== undefined &&
              binding.documentIds.every((id) => b.documentIds!.includes(id)))),
      )
    )
      throw new HoraeError(
        'KNOWLEDGE_SCOPE_DENIED',
        'Retrieval requires the current consumer document grant',
      );
    let indexed = indexedGenerations.get(binding.generationHash);
    if (indexed === undefined) {
      const generation = this.corpus(binding, 'standard-v1').generation;
      indexed = {
        indexed: !!generation.sparseIndex,
        legacy: generation.indexVersion === 'unicode-bm25-v1',
      };
      if (indexedGenerations.size >= 256)
        indexedGenerations.delete(indexedGenerations.keys().next().value!);
      indexedGenerations.set(binding.generationHash, indexed);
    }
    return knowledgeRanking(current.mode, indexed.indexed);
  }
  private plannedRequest(
    job: ContextJob,
    binding: KnowledgeBinding,
    search: Search,
    index: SemanticIndex,
    slot: ContextAuxiliary['slot'],
    resultKey: string,
    missing: ReturnType<typeof nextPlanBatch>,
  ): ContextAuxiliary {
    const { id: indexId, embedding: spec } = index;
    const read = sourceReader(this.artifacts);
    const input = missing.map((b) => {
      const bytes = read(b.artifactHash).subarray(b.offsetBytes, b.offsetBytes + b.lengthBytes);
      if (
        bytes.length !== b.lengthBytes ||
        createHash('sha256').update(bytes).digest('hex') !== b.contentHash
      )
        throw new HoraeError('SEMANTIC_INDEX_INVALID', 'Planned input differs from its source');
      return bytes.toString('utf8');
    });
    const embedding = {
      input,
      dimensions: spec.dimensions,
      ...(spec.sendInputType ? { inputType: 'document' as const } : {}),
    };
    while (
      input.length > 1 &&
      Buffer.byteLength(canonicalJson(embedding)) + 1 > slot.priceProfile.inputTokenCeiling
    ) {
      input.pop();
      missing.pop();
    }
    return {
      id: digest([job.id, indexId, missing.map((b) => b.blockId)]),
      kind: 'EMBED_INDEX',
      slot,
      request: {
        prompt: 'Embed authorized document blocks',
        maxOutputTokens: 1,
        embedding,
      },
      metadata: {
        indexId,
        resultKey,
        binding,
        search,
        dimensions: spec.dimensions,
        blockIds: missing.map((b) => b.blockId),
        inputBytes: input.reduce((n, s) => n + Buffer.byteLength(s), 0),
      },
    };
  }
  prepare(
    task: Task,
    job: ContextJob,
    binding: KnowledgeBinding,
    search: Search,
  ): ContextAuxiliary | null {
    if (search.mode !== 'HYBRID') return null;
    const ranking = this.assertBinding(job, binding);
    const version =
      ranking === 'standard-v1' || indexedGenerations.get(binding.generationHash)?.legacy
        ? PREVIOUS_BLOCK_INDEX_VERSION
        : BLOCK_INDEX_VERSION;
    const count = new Set(lexicalTokens(search.query, version)).size;
    if (!count || count > 64)
      throw new HoraeError(
        'INVALID_QUERY',
        'Enter a phrase with 1 to 64 distinct searchable terms.',
      );
    const resources = new ModelResourceAuthority(this.store, this.artifacts);
    const selected = resources.snapshot(task.id)?.pools.find((p) => p.role === 'EMBEDDING');
    if (!selected?.members.length)
      throw new HoraeError(
        'EMBEDDING_MODEL_REQUIRED',
        'Configure an Embedding API model or use LEXICAL',
      );
    const candidate = resources.route({
      taskId: task.id,
      scopeId: `embedding:${job.consumer.scopeId ?? 'root'}:${job.consumer.runId}`,
      epoch: job.consumer.scopeEpoch,
      role: 'EMBEDDING',
    }).candidate;
    const spec = candidate.capabilities?.embedding;
    if (!spec)
      throw new HoraeError('EMBEDDING_CAPABILITY_REQUIRED', 'Embedding identity is not frozen');
    const share = toolSurfacePolicy(
      new HarnessPolicyAuthority(this.store, this.artifacts).current(task.id).manifest,
    )?.contextReuse.sharedKnowledge;
    const normalizedBinding = {
      ...binding,
      ...(binding.documentIds ? { documentIds: [...binding.documentIds].sort() } : {}),
    };
    const sharedKey = digest([
      VECTOR_INDEX_VERSION,
      task.id,
      job.authorizationVersion,
      normalizedBinding,
      CHUNKER_VERSION,
      candidate.slot.modelBinding,
      spec,
    ]);
    const published = share
      ? this.store.getRecord<{ indexId: string }>('context-shared-index', sharedKey)
      : null;
    const ready =
      published && this.store.getRecord<SemanticIndex>('context-semantic-index', published.indexId);
    const indexId =
      ready?.status === 'READY'
        ? ready.id
        : digest([this.identity(job, normalizedBinding, ''), candidate.slot.modelBinding, spec]);
    const resultKey = this.queryVectorKey(job, binding, search, indexId);
    if (this.store.getRecord('context-hybrid-result', resultKey)) {
      const lookup = this.hybridLookup(job, binding, search, ranking);
      this.store.putRecord('context-hybrid-lookup', lookup, { resultKey });
      return null;
    }
    const ceiling = candidate.slot.priceProfile.inputTokenCeiling;
    const queryEmbedding = {
      input: [search.query],
      dimensions: spec.dimensions,
      ...(spec.sendInputType ? { inputType: 'query' as const } : {}),
    };
    if (Buffer.byteLength(canonicalJson(queryEmbedding)) + 1 > ceiling)
      throw new HoraeError('CONTEXT_AUXILIARY_CAPACITY', 'Embedding query exceeds model capacity');
    let index = this.store.getRecord<SemanticIndex>('context-semantic-index', indexId);
    if (!index) {
      const corpus = this.corpus(binding, ranking);
      const blocks = corpus.indexBlocks(search.query);
      checkCallBudget(task, plannedCalls(blocks, spec, ceiling));
      index = {
        id: indexId,
        generationHash: binding.generationHash,
        authorizationHash: this.identity(job, normalizedBinding, ''),
        modelBinding: candidate.slot.modelBinding,
        embedding: spec,
        chunkerVersion: corpus.chunkerVersion,
        status: 'BUILDING',
        startedAt: Date.now(),
        indexedBytes: 0,
        calls: [],
        manifestHash: null,
        ...preparePlan(this.artifacts, blocks),
      };
    }
    if (
      index.id !== indexId ||
      index.generationHash !== binding.generationHash ||
      canonicalJson(index.modelBinding) !== canonicalJson(candidate.slot.modelBinding) ||
      canonicalJson(index.embedding) !== canonicalJson(spec)
    )
      throw new HoraeError(
        'SEMANTIC_INDEX_INVALID',
        'Ready index does not match the selected vector space',
      );
    const batchSize = batchSizeFor(spec);
    const remaining = Math.ceil((index.blocks - index.cursor) / batchSize);
    // Even the cheapest path still needs a query and a management turn.
    checkCallBudget(task, remaining);
    if (index.status !== 'READY') {
      index.status = 'BUILDING';
      index.reason = null;
      this.store.putRecord('context-semantic-index', indexId, index);
    }
    const missing = nextPlanBatch(this.artifacts, index, batchSize);
    if (missing.length)
      return this.plannedRequest(job, binding, search, index, candidate.slot, resultKey, missing);
    if (index.status !== 'READY') publishVectors(this.store, this.artifacts, index);
    if (share && index.status === 'READY')
      this.store.putRecord('context-shared-index', sharedKey, {
        indexId,
        manifestHash: index.manifestHash,
      });
    return {
      id: digest([job.id, resultKey, 'query']),
      kind: 'EMBED_QUERY',
      slot: candidate.slot,
      request: {
        prompt: 'Embed the current evidence query',
        maxOutputTokens: 1,
        embedding: queryEmbedding,
      },
      metadata: {
        indexId,
        resultKey,
        binding,
        search,
        dimensions: spec.dimensions,
        blockIds: [],
        inputBytes: Buffer.byteLength(search.query),
      },
    };
  }
  accept(job: ContextJob, auxiliary: ContextAuxiliary, operationId: string, raw: unknown) {
    if (auxiliary.metadata.memory)
      return new MemoryQueryAuthority(this.store, this.artifacts).accept(
        job,
        auxiliary,
        operationId,
        raw,
      );
    const ranking = this.assertBinding(job, auxiliary.metadata.binding);
    const value = raw as { vectors?: number[][] };
    if (
      !Array.isArray(value.vectors) ||
      value.vectors.length !== auxiliary.request.embedding!.input.length
    )
      throw new HoraeError('EMBEDDING_RESPONSE_INVALID', 'Embedding batch size differs');
    const vectors = value.vectors.map((v) => normalizeVector(v, auxiliary.metadata.dimensions));
    const { indexId, binding, search } = auxiliary.metadata;
    const index = this.store.getRecord<SemanticIndex>('context-semantic-index', indexId);
    if (
      !index ||
      index.id !== indexId ||
      index.generationHash !== binding.generationHash ||
      canonicalJson(index.modelBinding) !== canonicalJson(auxiliary.slot.modelBinding) ||
      index.embedding.dimensions !== auxiliary.metadata.dimensions ||
      auxiliary.metadata.resultKey !== this.queryVectorKey(job, binding, search, indexId)
    )
      throw new HoraeError(
        'SEMANTIC_INDEX_INVALID',
        'Embedding is outside the prepared vector space',
      );
    if (auxiliary.kind === 'EMBED_INDEX') {
      acceptVectors(this.store, this.artifacts, index, auxiliary, operationId, vectors);
    } else {
      if (
        auxiliary.kind !== 'EMBED_QUERY' ||
        vectors.length !== 1 ||
        auxiliary.request.embedding!.input[0] !== search.query
      )
        throw new HoraeError('EMBEDDING_RESPONSE_INVALID', 'Expected the issued query input');
      // Retain only the normalized query vector. A warm result must still
      // recheck the generation, grant and original bytes on each use.
      const queryVectorHash = this.artifacts.put(canonicalJson(vectors[0])).hash;
      const resultKey = this.queryVectorKey(job, binding, search, indexId);
      this.store.putRecord('context-hybrid-result', resultKey, {
        result: { version: 2, queryVectorHash },
        indexId,
        queryOperationId: operationId,
        createdAt: Date.now(),
      });
      const lookup = this.hybridLookup(job, binding, search, ranking);
      this.store.putRecord('context-hybrid-lookup', lookup, { resultKey });
    }
  }
  result(job: ContextJob, binding: KnowledgeBinding, search: Search, maxHits = Infinity) {
    const ranking = this.assertBinding(job, binding);
    const corpus = this.corpus(binding, ranking);
    if (search.mode !== 'HYBRID') return corpus.searchBlocks(search.query, false, maxHits);
    const lookup = this.store.getRecord<{ resultKey: string }>(
      'context-hybrid-lookup',
      this.hybridLookup(job, binding, search, ranking),
    );
    const cached =
      lookup &&
      this.store.getRecord<{
        result: { version: 2; queryVectorHash: string };
        indexId: string;
      }>('context-hybrid-result', lookup.resultKey);
    if (
      !lookup ||
      !cached ||
      cached.result.version !== 2 ||
      lookup.resultKey !== this.queryVectorKey(job, binding, search, cached.indexId)
    )
      throw new HoraeError('SEMANTIC_INDEX_NOT_READY', 'Hybrid preparation has not completed');
    const index = this.store.getRecord<SemanticIndex>('context-semantic-index', cached.indexId);
    if (!index || index.id !== cached.indexId || index.generationHash !== binding.generationHash)
      throw new HoraeError('SEMANTIC_INDEX_INVALID', 'Hybrid index does not match this generation');
    const query = readVector(
      this.artifacts,
      cached.result.queryVectorHash,
      index.embedding.dimensions,
    );
    const similarity = semanticScores(this.artifacts, index, query);
    return hybridSearch(corpus, search.query, similarity, this.artifacts, maxHits);
  }
}
