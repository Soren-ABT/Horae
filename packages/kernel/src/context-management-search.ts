import { toolSurfacePolicy } from '../../contracts/src/runtime-learning.js';

import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import { type ManagerRead, type ContextJob } from '../../contracts/src/context-management.js';

import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { KnowledgeCorpus } from '../../knowledge/src/corpus.js';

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
} from './context-management-search-projection.js';
/** Owns granted knowledge search, reopening and exact snippet accounting. */
export class ContextManagementSearch {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private state: Pick<ContextManagementState, 'limits' | 'checkKnowledge' | 'charge'>,
  ) {}
  read(task: Task, job: ContextJob, request: Extract<ManagerRead, { kind: 'KNOWLEDGE_SEARCH' }>) {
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
    const blockKey = (id: string) =>
      'knowledge:' + contextDigest([binding.collectionId, binding.generationHash, id]).slice(0, 48);
    const included = new Set(
      hits
        .flatMap((h) => [h.blockId, h.parentId, h.previousId, h.nextId, ...h.relatedIds])
        .filter(Boolean),
    );
    if (reopening && hits.length === 0)
      for (const block of result.blocks.filter(unseen).slice(0, request.limit))
        included.add(block.blockId);
    const directory = projectKnowledgeDirectory(corpus, binding, result.blocks, included, blockKey);
    const snippets = projectKnowledgeSnippets(job, hits, directory, blockKey);
    appendVisualSnippets(this.artifacts, job, visualHits, directory, snippets);
    const total = snippets.reduce((n, s) => n + s.lengthBytes, 0);
    if (job.readBytes + total > limits.maxReadBytes)
      throw new HoraeError(
        'CONTEXT_READ_LIMIT',
        'Search snippets exceed the remaining read budget',
      );
    this.state.charge(
      task,
      Buffer.byteLength(canonicalJson({ directory, snippets })),
      result.scannedBytes,
    );
    for (const block of directory)
      if (!job.blocks.some((b) => b.blockId === block.blockId)) job.blocks.push(block);
    job.readBytes += total;
    for (const receipt of snippets) {
      if (!job.reads.some((r) => r.id === receipt.id)) job.reads.push(receipt);
      this.store.putRecord('context-read-receipt', receipt.id, {
        ...receipt,
        jobId: job.id,
        consumer: job.consumer,
        authorizationVersion: job.authorizationVersion,
      });
    }
    job.feedback = canonicalJson({
      search: {
        indexVersion: result.indexVersion,
        totalMatches: result.hits.length,
        ...(reopening ? { reopened: true, broadenedDirectory: hits.length === 0 } : {}),
        hits: hits.map((h) => ({
          blockId: blockKey(h.blockId),
          score: h.score,
          offsetBytes: h.excerptOffsetBytes,
        })),
        directory,
        visualHits: visualHits.map((h) => ({
          blockId: h.blockId,
          pageIndex: h.pageIndex,
          score: h.score,
          assurance: 'MODEL_TRANSCRIPTION',
        })),
      },
    });
  }
}
