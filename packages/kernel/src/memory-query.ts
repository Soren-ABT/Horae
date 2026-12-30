import { memoryRetrievalState } from './memory-retrieval-state.js';
import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type {
  ContextJob,
  ContextAuxiliary,
  ManagerRead,
} from '../../contracts/src/context-management.js';
import type { TaskMemoryEntry } from '../../contracts/src/context-runtime.js';
import type { ProjectExperience } from '../../contracts/src/runtime-learning.js';
import { TaskMemoryAuthority } from './context-runtime.js';
import { ProjectMemoryAuthority } from './project-memory.js';
import { MemoryDiscoveryAuthority } from './memory-discovery.js';
import { memoryUtility } from './memory-selection.js';
import { ModelResourceAuthority } from './model-resources.js';
import { normalizeVector } from './context-retrieval.js';

const digest = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
type Search = Extract<ManagerRead, { kind: 'MEMORY_QUERY' }>;
type Item = (TaskMemoryEntry | ProjectExperience) & { sourceKind: string };

/** One authorized candidate set for lexical and semantic ranking, before truncation. */
export class MemoryQueryAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  candidates(task: Task, scopeId: string | null, search: Search): Item[] {
    const local = new TaskMemoryAuthority(this.store, this.artifacts);
    const shared = new ProjectMemoryAuthority(this.store, this.artifacts);
    const discovery = new MemoryDiscoveryAuthority(this.store, this.artifacts);
    const query = {
      query: search.query,
      conditions: search.conditions,
      sourceHashes: search.sourceHashes,
      purpose: search.intent,
    };
    const items: Item[] = [
      ...this.store
        .listRecords<TaskMemoryEntry>('task-memory')
        .filter((e) => local.readable(task, scopeId, e.id, e.version))
        .map((e) => ({ ...e, sourceKind: 'memory' })),
      ...this.store
        .listRecords<ProjectExperience>('project-memory')
        .filter((e) => shared.readable(task, scopeId, e.id, e.version))
        .map((e) => ({ ...e, sourceKind: 'project-memory' })),
      ...this.store
        .listRecords<ProjectExperience>('personal-memory')
        .filter((e) => discovery.readablePersonal(task, e.id, e.version))
        .map((e) => ({ ...e, sourceKind: 'personal-memory' })),
      ...discovery
        .cases(task, scopeId, query, search.mode === 'HYBRID')
        .map((r) => ({ ...r.entry, sourceKind: 'memory-case' })),
    ];
    return items
      .filter(
        (e) =>
          (search.includeArchived || memoryRetrievalState(this.store, e) !== 'ARCHIVED') &&
          (search.mode === 'HYBRID' || memoryUtility(e, query).relevance > 0) &&
          (search.intent === 'COUNTEREXAMPLE' ||
            !!e.details?.failureSignals?.length ||
            !!e.details?.relations?.some((r) => r.kind === 'CONTRADICTS') ||
            memoryUtility(e, query).status !== 'CONDITION_MISMATCH'),
      )
      .sort(
        (a, b) =>
          memoryUtility(b, query).score - memoryUtility(a, query).score || a.id.localeCompare(b.id),
      );
  }
  prepare(task: Task, job: ContextJob, search: Search): ContextAuxiliary | null {
    if (search.mode !== 'HYBRID') return null;
    const resources = new ModelResourceAuthority(this.store, this.artifacts);
    const candidate = resources.route({
      taskId: task.id,
      scopeId: `embedding:${job.consumer.scopeId ?? 'root'}:${job.consumer.runId}`,
      epoch: job.consumer.scopeEpoch,
      role: 'EMBEDDING',
    }).candidate;
    const spec = candidate.capabilities?.embedding;
    if (!spec)
      throw new HoraeError(
        'EMBEDDING_CAPABILITY_REQUIRED',
        'Configure an embedding model or use lexical memory retrieval',
      );
    const items = this.candidates(task, job.consumer.scopeId, search);
    const indexId = digest(['memory-v2', candidate.slot.modelBinding, spec]);
    const resultKey = digest([
      job.consumer,
      task.authorizationVersion,
      search,
      items.map((e) => [e.id, e.version]),
      indexId,
    ]);
    if (this.store.getRecord('memory-hybrid-result', resultKey)) {
      this.store.putRecord('memory-hybrid-lookup', digest([job.id, search]), { resultKey });
      return null;
    }
    const index = this.store.getRecord<any>('context-semantic-index', indexId) ?? {
      id: indexId,
      calls: [],
      indexedBytes: 0,
      startedAt: Date.now(),
      status: 'BUILDING',
    };
    this.store.putRecord('context-semantic-index', indexId, index);
    const missing = items
      .filter((e) => !this.store.getRecord('context-semantic-vector', digest([indexId, e.version])))
      .slice(0, Math.max(1, Math.min(8, Math.floor(170000 / (spec.dimensions * 24)))));
    const input = missing.length
      ? missing.map((e) =>
          canonicalJson({ key: e.key, content: e.content, details: e.details ?? null }),
        )
      : [search.query];
    while (
      input.length > 1 &&
      Buffer.byteLength(canonicalJson(input)) + 1024 > candidate.slot.priceProfile.inputTokenCeiling
    ) {
      input.pop();
      missing.pop();
    }
    if (
      Buffer.byteLength(canonicalJson(input)) + 1024 >
      candidate.slot.priceProfile.inputTokenCeiling
    )
      throw new HoraeError(
        'MEMORY_EMBEDDING_CAPACITY',
        'Memory representation exceeds the embedding input budget',
      );
    return {
      id: digest([job.id, resultKey, missing.map((e) => e.version)]),
      kind: missing.length ? 'EMBED_INDEX' : 'EMBED_QUERY',
      slot: candidate.slot,
      request: {
        prompt: 'Embed authorized memory representations',
        maxOutputTokens: 1,
        embedding: {
          input,
          dimensions: spec.dimensions,
          ...(spec.sendInputType
            ? { inputType: missing.length ? ('document' as const) : ('query' as const) }
            : {}),
        },
      },
      metadata: {
        memory: true,
        indexId,
        resultKey,
        search,
        dimensions: spec.dimensions,
        blockIds: missing.map((e) => e.version),
        inputBytes: input.reduce((n, s) => n + Buffer.byteLength(s), 0),
        items: items.map((e) => ({ id: e.id, version: e.version })),
      },
    };
  }
  accept(job: ContextJob, auxiliary: ContextAuxiliary, operationId: string, raw: unknown) {
    const value = raw as { vectors?: number[][] };
    if (
      !Array.isArray(value.vectors) ||
      value.vectors.length !== auxiliary.request.embedding!.input.length
    )
      throw new HoraeError('EMBEDDING_RESPONSE_INVALID', 'Embedding batch size differs');
    const vectors = value.vectors.map((v) => normalizeVector(v, auxiliary.metadata.dimensions));
    const { indexId, resultKey, search, blockIds, items } = auxiliary.metadata;
    if (auxiliary.kind === 'EMBED_INDEX') {
      for (const [i, version] of (blockIds as string[]).entries())
        this.store.putRecord('context-semantic-vector', digest([indexId, version]), {
          vectorHash: this.artifacts.put(canonicalJson(vectors[i])).hash,
          operationId,
        });
      const index = this.store.getRecord<any>('context-semantic-index', indexId)!;
      index.completedOperations ??= [];
      if (!index.completedOperations.includes(operationId)) {
        index.completedOperations.push(operationId);
        index.indexedBytes += auxiliary.metadata.inputBytes;
      }
      index.elapsedMs = Date.now() - index.startedAt;
      this.store.putRecord('context-semantic-index', indexId, index);
      return;
    }
    const semantic = (items as Array<{ id: string; version: string }>)
      .map((e) => {
        const saved = this.store.getRecord<{ vectorHash: string }>(
          'context-semantic-vector',
          digest([indexId, e.version]),
        )!;
        const vector = JSON.parse(
          this.artifacts.read(saved.vectorHash).toString('utf8'),
        ) as number[];
        return { ...e, score: vector.reduce((n, v, i) => n + v * vectors[0]![i]!, 0) };
      })
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const scores = new Map<string, number>();
    (items as Array<{ id: string }>).forEach((e, i) => scores.set(e.id, 1 / (61 + i)));
    semantic.forEach((e, i) => scores.set(e.id, (scores.get(e.id) ?? 0) + 1 / (61 + i)));
    this.store.putRecord('memory-hybrid-result', resultKey, {
      scores: [...scores],
      queryOperationId: operationId,
    });
    this.store.putRecord('memory-hybrid-lookup', digest([job.id, search]), { resultKey });
  }
  result(task: Task, job: ContextJob, search: Search) {
    const items = this.candidates(task, job.consumer.scopeId, search);
    if (search.mode !== 'HYBRID') return items;
    const lookup = this.store.getRecord<{ resultKey: string }>(
      'memory-hybrid-lookup',
      digest([job.id, search]),
    );
    const result =
      lookup &&
      this.store.getRecord<{ scores: Array<[string, number]> }>(
        'memory-hybrid-result',
        lookup.resultKey,
      );
    if (!result)
      throw new HoraeError('MEMORY_HYBRID_NOT_READY', 'Complete embedding retrieval first');
    const scores = new Map(result.scores);
    return items.sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0));
  }
}
