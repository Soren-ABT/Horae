import { toolSurfacePolicy } from '../../contracts/src/runtime-learning.js';

import { HoraeError, type Task } from '../../contracts/src/index.js';
import { type ManagerRead, type ContextJob } from '../../contracts/src/context-management.js';

import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { KnowledgeCorpus } from '../../knowledge/src/corpus.js';
import { FUSION_VERSION } from '../../knowledge/src/hybrid-ranking.js';
import { knowledgeRanking } from './knowledge-state.js';

import { HarnessPolicyAuthority } from './harness-policy.js';

import { contextDigest } from './context-candidates.js';

import { ContextResearchAuthority } from './context-research.js';

import { ContextRetrievalAuthority } from './context-retrieval.js';
import { ContextDocumentAuthority } from './context-documents.js';

import { ContextManagementState } from './context-management-state.js';
import {
  projectKnowledgeDirectory,
  projectKnowledgeSnippets,
  appendVisualSnippets,
  supplementKnowledgeSearch,
} from './context-management-search-projection.js';
/** Owns granted knowledge search, reopening and exact snippet accounting. */
export class ContextManagementSearch {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private state: Pick<ContextManagementState, 'limits' | 'checkKnowledge' | 'charge'>,
  ) {}
  read(
    task: Task,
    job: ContextJob,
    request: Extract<ManagerRead, { kind: 'KNOWLEDGE_SEARCH' }>,
    lastInBatch = true,
  ) {
    const limits = this.state.limits(job);

    const bindings = job.knowledgeBindings.filter(
      (b) => !request.collectionId || b.collectionId === request.collectionId,
    );
    if (bindings.length !== 1)
      throw new HoraeError(
        'KNOWLEDGE_TARGET_REQUIRED',
        'Select one issued collectionId for this search',
      );
    const binding = bindings[0]!;
    this.state.checkKnowledge(task, job, binding);
    const corpus = new KnowledgeCorpus(
      this.artifacts.directory,
      binding.generationHash,
      binding.documentIds,
    );
    const result = new ContextRetrievalAuthority(this.store, this.artifacts).result(
      job,
      binding,
      request,
      request.gapId ? Infinity : request.limit,
    );
    const visualHits = new ContextDocumentAuthority(this.store, this.artifacts).search(
      job,
      request.query,
      binding.collectionId,
      Math.max(1, Math.floor(request.limit / 2)),
    );
    const reopening =
      toolSurfacePolicy(
        new HarnessPolicyAuthority(this.store, this.artifacts).get(job.policyHash).manifest,
      )?.contextReuse.selection === 'REOPEN' && !!request.gapId;
    const seen = reopening
      ? new ContextResearchAuthority(this.store, this.artifacts).searchSources(job, request.gapId!)
      : [];
    const unseen = (block: { artifactHash: string; offsetBytes: number; lengthBytes: number }) =>
      !seen.some(
        (s) =>
          s.artifactHash === block.artifactHash &&
          s.offsetBytes <= block.offsetBytes &&
          s.offsetBytes + s.lengthBytes >= block.offsetBytes + block.lengthBytes,
      );
    const hits = result.hits
      .filter(
        (h) =>
          !reopening ||
          unseen({
            artifactHash: h.artifactHash,
            offsetBytes: h.excerptOffsetBytes,
            lengthBytes: h.excerptBytes,
          }),
      )
      .slice(0, request.limit - visualHits.length);
    // Equal text can have different paths and PDF originals. A projected reference
    // belongs to the specific authorized document, even when its vector is shared.
    const blockKey = (documentId: string, id: string) =>
      'knowledge:' +
      contextDigest([binding.collectionId, binding.generationHash, documentId, id]).slice(0, 48);
    const included = new Set(
      hits.flatMap((h) =>
        [h.blockId, h.parentId, h.previousId, h.nextId, ...h.relatedIds].flatMap((id) =>
          id ? [h.documentId + id] : [],
        ),
      ),
    );
    if (reopening && hits.length === 0)
      for (const block of result.blocks.filter(unseen).slice(0, request.limit))
        included.add(block.documentId + block.blockId);
    const directory = projectKnowledgeDirectory(corpus, binding, result.blocks, included, blockKey);
    const snippets = projectKnowledgeSnippets(job, hits, directory, blockKey);
    appendVisualSnippets(this.artifacts, job, visualHits, directory, snippets);
    const total = snippets.reduce((n, s) => n + s.lengthBytes, 0);
    if (job.readBytes + total > limits.maxReadBytes)
      throw new HoraeError(
        'CONTEXT_READ_LIMIT',
        'Search snippets exceed the remaining read budget',
      );
    const search = {
      indexVersion: result.indexVersion,
      ranking: knowledgeRanking(task.mode, !!corpus.generation.sparseIndex),
      ...(request.mode === 'HYBRID' ? { fusionVersion: FUSION_VERSION } : {}),
      mode: request.mode ?? 'LEXICAL',
      ...(request.mode === 'LEXICAL' && job.feedback?.startsWith('KNOWLEDGE_LEXICAL_FALLBACK:')
        ? { fallbackReason: job.feedback.slice('KNOWLEDGE_LEXICAL_FALLBACK:'.length) }
        : {}),
      totalMatches: result.totalMatches,
      ...(reopening ? { reopened: true, broadenedDirectory: hits.length === 0 } : {}),
      hits: hits.map((h) => ({
        blockId: blockKey(h.documentId, h.blockId),
        score: h.score,
        offsetBytes: h.excerptOffsetBytes,
      })),
      visualHits: visualHits.map((h) => ({
        blockId: h.blockId,
        pageIndex: h.pageIndex,
        score: h.score,
        assurance: 'MODEL_TRANSCRIPTION',
      })),
    };
    const projection = supplementKnowledgeSearch({
      store: this.store,
      artifacts: this.artifacts,
      task,
      job,
      limits,
      lastInBatch,
      corpus,
      binding,
      query: request.query,
      hits,
      blocks: result.blocks,
      seen,
      directory,
      snippets,
      blockKey,
      search,
      total,
      scannedBytes: result.scannedBytes,
    });
    this.state.charge(task, projection.resultBytes, projection.scannedBytes);
    for (const block of projection.directory)
      if (!job.blocks.some((b) => b.blockId === block.blockId)) job.blocks.push(block);
    job.readBytes += projection.total;
    for (const receipt of projection.snippets) {
      if (!job.reads.some((r) => r.id === receipt.id)) job.reads.push(receipt);
      this.store.putRecord('context-read-receipt', receipt.id, {
        ...receipt,
        jobId: job.id,
        consumer: job.consumer,
        authorizationVersion: job.authorizationVersion,
      });
    }
    job.feedback = projection.feedback;
  }
}
