import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import type {
  ContextJob,
  ContextAuxiliary,
  ManagerRead,
} from '../../contracts/src/context-management.js';
import type { KnowledgeBinding } from '../../contracts/src/knowledge.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { KnowledgeCorpus } from '../../knowledge/src/corpus.js';
import { CHUNKER_VERSION } from '../../knowledge/src/text-blocks.js';
import { ModelResourceAuthority } from './model-resources.js';
import { MemoryQueryAuthority } from './memory-query.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
import { toolSurfacePolicy } from '../../contracts/src/runtime-learning.js';

const digest = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
type Search = Extract<ManagerRead, { kind: 'KNOWLEDGE_SEARCH' }>;
type Result = ReturnType<KnowledgeCorpus['searchBlocks']>;
export function normalizeVector(vector: number[], dimension: number) {
  if (vector.length !== dimension || vector.some((v) => !Number.isFinite(v)))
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
    const index = this.store.getRecord<any>('context-semantic-index', auxiliary.metadata.indexId)!;
    if (!index.calls.includes(operationId)) index.calls.push(operationId);
    this.store.putRecord('context-semantic-index', index.id, index);
  }
  interrupted(auxiliary: ContextAuxiliary, state: string, reason: string | null) {
    if (auxiliary.kind !== 'EMBED_INDEX') return;
    const index = this.store.getRecord<any>('context-semantic-index', auxiliary.metadata.indexId);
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
  private corpus(binding: KnowledgeBinding) {
    return new KnowledgeCorpus(
      this.artifacts.directory,
      binding.generationHash,
      binding.documentIds,
    );
  }
  private identity(job: ContextJob, binding: KnowledgeBinding, query: string) {
    return digest([
      job.consumer.taskId,
      job.consumer.scopeId,
      job.authorizationVersion,
      binding,
      CHUNKER_VERSION,
      'rrf60-v1',
      query,
    ]);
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
  }
  prepare(
    task: Task,
    job: ContextJob,
    binding: KnowledgeBinding,
    search: Search,
  ): ContextAuxiliary | null {
    if (search.mode !== 'HYBRID') return null;
    this.assertBinding(job, binding);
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
      published && this.store.getRecord<any>('context-semantic-index', published.indexId);
    const indexId =
      ready?.status === 'READY'
        ? ready.id
        : digest([this.identity(job, normalizedBinding, ''), candidate.slot.modelBinding, spec]);
    const resultKey = digest([this.identity(job, binding, search.query), indexId]);
    if (this.store.getRecord('context-hybrid-result', resultKey)) {
      this.store.putRecord('context-hybrid-lookup', digest([job.id, search]), { resultKey });
      return null;
    }
    const lexical = this.corpus(binding).searchBlocks(search.query);
    const index = this.store.getRecord<any>('context-semantic-index', indexId) ?? {
      id: indexId,
      generationHash: binding.generationHash,
      authorizationHash: this.identity(job, binding, ''),
      modelBinding: candidate.slot.modelBinding,
      embedding: spec,
      chunkerVersion: CHUNKER_VERSION,
      status: 'BUILDING',
      startedAt: Date.now(),
      indexedBytes: 0,
      calls: [],
      blocks: lexical.blocks.length,
      manifestHash: null,
    };
    if (index.status !== 'READY') {
      index.status = 'BUILDING';
      index.reason = null;
    }
    this.store.putRecord('context-semantic-index', indexId, index);
    const batchSize = Math.max(1, Math.min(8, Math.floor(170000 / (spec.dimensions * 24))));
    const missing = lexical.blocks
      .filter((b) => !this.store.getRecord('context-semantic-vector', digest([indexId, b.blockId])))
      .slice(0, batchSize);
    if (missing.length) {
      const input = missing.map((b) =>
        this.artifacts
          .read(b.artifactHash)
          .subarray(b.offsetBytes, b.offsetBytes + b.lengthBytes)
          .toString('utf8'),
      );
      while (
        input.length > 1 &&
        Buffer.byteLength(canonicalJson({ input, dimensions: spec.dimensions })) + 1 >
          candidate.slot.priceProfile.inputTokenCeiling
      ) {
        input.pop();
        missing.pop();
      }
      return {
        id: digest([job.id, indexId, missing.map((b) => b.blockId)]),
        kind: 'EMBED_INDEX',
        slot: candidate.slot,
        request: {
          prompt: 'Embed authorized document blocks',
          maxOutputTokens: 1,
          embedding: { input, dimensions: spec.dimensions },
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
    if (index.status !== 'READY') {
      index.manifestHash = this.artifacts.put(
        canonicalJson({
          indexId,
          generationHash: binding.generationHash,
          model: candidate.slot.modelBinding,
          embedding: spec,
          blocks: lexical.blocks.map((b) => ({
            blockId: b.blockId,
            artifactHash: b.artifactHash,
            offsetBytes: b.offsetBytes,
            lengthBytes: b.lengthBytes,
            vectorHash: this.store.getRecord<any>(
              'context-semantic-vector',
              digest([indexId, b.blockId]),
            ).vectorHash,
          })),
        }),
      ).hash;
      index.status = 'READY';
      index.completedAt = Date.now();
      this.store.putRecord('context-semantic-index', indexId, index);
    }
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
        embedding: { input: [search.query], dimensions: spec.dimensions },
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
    this.assertBinding(job, auxiliary.metadata.binding);
    const value = raw as { vectors?: number[][] };
    if (
      !Array.isArray(value.vectors) ||
      value.vectors.length !== auxiliary.request.embedding!.input.length
    )
      throw new HoraeError('EMBEDDING_RESPONSE_INVALID', 'Embedding batch size differs');
    const vectors = value.vectors.map((v) => normalizeVector(v, auxiliary.metadata.dimensions));
    const { indexId, binding, resultKey, search } = auxiliary.metadata;
    if (auxiliary.kind === 'EMBED_INDEX') {
      for (const [i, blockId] of auxiliary.metadata.blockIds.entries()) {
        const id = digest([indexId, blockId]);
        this.store.putRecord('context-semantic-vector', id, {
          id,
          indexId,
          blockId,
          vectorHash: this.artifacts.put(canonicalJson(vectors[i])).hash,
          operationId,
        });
      }
      const index = this.store.getRecord<any>('context-semantic-index', indexId)!;
      if (!index.calls.includes(operationId)) index.calls.push(operationId);
      index.completedOperations ??= [];
      if (!index.completedOperations.includes(operationId)) {
        index.completedOperations.push(operationId);
        index.indexedBytes += auxiliary.metadata.inputBytes;
      }
      index.elapsedMs = Date.now() - index.startedAt;
      this.store.putRecord('context-semantic-index', indexId, index);
    } else {
      const result = this.corpus(binding).searchBlocks(search.query);
      const semantic = result.blocks
        .map((block) => {
          const saved = this.store.getRecord<any>(
            'context-semantic-vector',
            digest([indexId, block.blockId]),
          );
          const vector: number[] = JSON.parse(
            this.artifacts.read(saved.vectorHash).toString('utf8'),
          );
          return { block, score: vector.reduce((n, v, i) => n + v * vectors[0]![i]!, 0) };
        })
        .sort((a, b) => b.score - a.score || a.block.blockId.localeCompare(b.block.blockId));
      const scores = new Map<string, number>();
      result.hits.forEach((h, i) => scores.set(h.blockId, 1 / (60 + i + 1)));
      semantic.forEach((h, i) =>
        scores.set(h.block.blockId, (scores.get(h.block.blockId) ?? 0) + 1 / (60 + i + 1)),
      );
      const ranked = result.blocks
        .map((b) => ({ b, score: scores.get(b.blockId) ?? 0 }))
        .sort((a, b) => b.score - a.score || a.b.blockId.localeCompare(b.b.blockId));
      const seen: Array<{ artifactHash: string; offsetBytes: number; lengthBytes: number }> = [];
      const hits = ranked.flatMap(({ b, score }): Result['hits'] => {
        if (
          seen.some(
            (s) =>
              s.artifactHash === b.artifactHash &&
              Math.max(s.offsetBytes, b.offsetBytes) <
                Math.min(s.offsetBytes + s.lengthBytes, b.offsetBytes + b.lengthBytes),
          )
        )
          return [];
        seen.push(b);
        const lexical = result.hits.find((h) => h.blockId === b.blockId);
        if (lexical) return [{ ...lexical, score }];
        const bytes = this.artifacts.read(b.artifactHash);
        let end = Math.min(b.offsetBytes + b.lengthBytes, b.offsetBytes + 1536);
        while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
        const excerpt = bytes.subarray(b.offsetBytes, end).toString('utf8');
        const pdfSpans = b.pdfSpans?.flatMap((span) => {
          const startBytes = Math.max(b.offsetBytes, span.startBytes);
          const endBytes = Math.min(end, span.endBytes);
          return endBytes > startBytes
            ? [
                {
                  ...span,
                  startBytes,
                  endBytes,
                  pageStartBytes: span.pageStartBytes + startBytes - span.startBytes,
                  pageEndBytes: span.pageStartBytes + endBytes - span.startBytes,
                },
              ]
            : [];
        });
        return [
          {
            ...b,
            ...(pdfSpans
              ? {
                  pdfSpans,
                  includesSyntheticSeparator:
                    pdfSpans.reduce((n, s) => n + s.endBytes - s.startBytes, 0) !==
                    end - b.offsetBytes,
                }
              : {}),
            score,
            excerpt,
            excerptOffsetBytes: b.offsetBytes,
            excerptBytes: end - b.offsetBytes,
          } as Result['hits'][number],
        ];
      });
      this.store.putRecord('context-hybrid-result', resultKey, {
        result: { ...result, hits },
        indexId,
        queryOperationId: operationId,
        createdAt: Date.now(),
      });
      this.store.putRecord('context-hybrid-lookup', digest([job.id, search]), { resultKey });
    }
  }
  result(job: ContextJob, binding: KnowledgeBinding, search: Search): Result {
    this.assertBinding(job, binding);
    if (search.mode !== 'HYBRID') {
      const key = this.identity(job, binding, search.query);
      const old = this.store.getRecord<{ result: Result }>('context-lexical-result', key);
      if (old) return old.result;
      const result = this.corpus(binding).searchBlocks(search.query);
      this.store.putRecord('context-lexical-result', key, { result });
      return result;
    }
    const lookup = this.store.getRecord<{ resultKey: string }>(
      'context-hybrid-lookup',
      digest([job.id, search]),
    );
    const result =
      lookup && this.store.getRecord<{ result: Result }>('context-hybrid-result', lookup.resultKey);
    if (!result)
      throw new HoraeError('SEMANTIC_INDEX_NOT_READY', 'Hybrid preparation has not completed');
    return result.result;
  }
}
