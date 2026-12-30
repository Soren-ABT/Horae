import { createHash } from 'node:crypto';

import {
  type ContextBlock,
  type ContextJob,
  type ContextReadReceipt,
} from '../../contracts/src/context-management.js';
import type { KnowledgeBinding } from '../../contracts/src/knowledge.js';

import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { canonicalJson, type Task } from '../../contracts/src/index.js';
import { ContextManagerPacket } from './context-management-dispatch.js';
import type { ContextManagementState } from './context-management-state.js';
import {
  knowledgeNeighbors,
  remainingSearchBudget,
  unmatchedIdentifiers,
} from './context-knowledge-neighbors.js';
import { KnowledgeCorpus } from '../../knowledge/src/corpus.js';

import { contextDigest, readContextRange } from './context-candidates.js';

import { ContextRetrievalAuthority } from './context-retrieval.js';
import { ContextDocumentAuthority } from './context-documents.js';

type SearchResult = ReturnType<ContextRetrievalAuthority['result']>;
export type KnowledgeSnippet = Pick<
  SearchResult['hits'][number],
  | 'documentId'
  | 'blockId'
  | 'artifactHash'
  | 'offsetBytes'
  | 'lengthBytes'
  | 'excerptOffsetBytes'
  | 'excerptBytes'
  | 'excerpt'
  | 'origin'
  | 'pdfSpans'
  | 'includesSyntheticSeparator'
>;
type VisualHits = ReturnType<ContextDocumentAuthority['search']>;
type SearchProjection = {
  directory: ContextBlock[];
  snippets: ContextReadReceipt[];
  feedback: string;
  resultBytes: number;
  scannedBytes: number;
  total: number;
};
type ProjectionInput = Pick<
  SearchProjection,
  'directory' | 'snippets' | 'total' | 'scannedBytes'
> & {
  store: Store;
  artifacts: ArtifactStore;
  task: Task;
  job: ContextJob;
  limits: ReturnType<ContextManagementState['limits']>;
  lastInBatch: boolean;
  corpus: KnowledgeCorpus;
  binding: KnowledgeBinding;
  query: string;
  hits: SearchResult['hits'];
  blocks: SearchResult['blocks'];
  seen: Pick<ContextBlock, 'artifactHash' | 'offsetBytes' | 'lengthBytes'>[];
  blockKey: (documentId: string, id: string) => string;
  search: { hits: { blockId: string; score: number; offsetBytes: number }[] };
};
const size = (value: unknown) => Buffer.byteLength(canonicalJson(value));

function fitsPacket(input: ProjectionInput, projection: SearchProjection) {
  const { job, task, limits, store, artifacts } = input;
  if (Buffer.byteLength(projection.feedback) > limits.maxCandidateBytes) return false;
  const blocks = [
    ...job.blocks,
    ...projection.directory.filter((b) => !job.blocks.some((p) => p.blockId === b.blockId)),
  ];
  if (blocks.length > limits.maxCandidateCount || size(blocks) > limits.maxCandidateBytes)
    return false;
  const reads = [
    ...job.reads,
    ...projection.snippets.filter((r) => !job.reads.some((p) => p.id === r.id)),
  ];
  try {
    new ContextManagerPacket(store, artifacts).project(
      task,
      {
        ...job,
        blocks,
        reads,
        feedback: projection.feedback,
        readBytes: job.readBytes + projection.total,
      },
      limits,
    );
    return true;
  } catch {
    // A preview cannot authorize extra context if any packet input is missing.
    // Dispatch still applies its normal validation to the unmodified primary list.
    return false;
  }
}

export function supplementKnowledgeSearch(input: ProjectionInput): SearchProjection {
  const {
    store,
    artifacts,
    task,
    job,
    limits,
    corpus,
    binding,
    query,
    hits,
    blocks,
    seen,
    blockKey,
    search,
  } = input;
  const { directory, snippets, total, scannedBytes } = input;
  const feedback = canonicalJson({ search: { ...search, directory } });
  const primary = {
    directory,
    snippets,
    total,
    scannedBytes,
    feedback,
    resultBytes: size({ directory, snippets }),
  };
  if (!input.lastInBatch || !hits.length || !corpus.generation.sparseIndex) return primary;
  const budget = remainingSearchBudget(store, task.id);
  if (primary.resultBytes >= budget.result || scannedBytes > budget.scan) return primary;
  const labels = search.hits.map((meta, i) => {
    const missing = unmatchedIdentifiers(query, hits[i]!);
    return missing.length ? { ...meta, unmatchedIdentifiers: missing } : meta;
  });
  const withLabels = { ...search, hits: labels };
  const extras = knowledgeNeighbors(
    artifacts,
    corpus,
    query,
    { hits, blocks },
    [...seen, ...job.reads, ...snippets],
    limits.maxReadBytes - job.readBytes - total,
    budget.scan - scannedBytes,
  );
  primary.scannedBytes += extras.scannedBytes;
  if (extras.items.length) {
    const selected = extras.items.filter(
      ({ block }) =>
        !directory.some((b) => b.blockId === blockKey(block.documentId, block.blockId)),
    );
    const included = new Set(selected.map(({ block: b }) => b.documentId + b.blockId));
    const extendedDirectory = [
      ...directory,
      ...projectKnowledgeDirectory(
        corpus,
        binding,
        selected.map((s) => s.block),
        included,
        blockKey,
      ),
    ];
    const additions = projectKnowledgeSnippets(
      job,
      extras.items.map((s) => s.snippet),
      extendedDirectory,
      blockKey,
    );
    const expanded = [...snippets, ...additions];
    const neighbors = extras.items.map(({ anchor }, i) => ({
      anchorBlockId: blockKey(anchor.documentId, anchor.blockId),
      blockId: additions[i]!.blockId,
      offsetBytes: additions[i]!.offsetBytes,
      lengthBytes: additions[i]!.lengthBytes,
    }));
    const candidate = {
      directory: extendedDirectory,
      snippets: expanded,
      total: total + additions.reduce((sum, receipt) => sum + receipt.lengthBytes, 0),
      scannedBytes: primary.scannedBytes,
      feedback: canonicalJson({
        search: { ...withLabels, directory: extendedDirectory, neighbors },
      }),
      resultBytes:
        size({ directory: extendedDirectory, snippets: expanded, neighbors }) +
        size(labels) -
        size(search.hits),
    };
    if (candidate.resultBytes <= budget.result && fitsPacket(input, candidate)) return candidate;
  }
  if (labels.some((h) => 'unmatchedIdentifiers' in h)) {
    const candidate = {
      ...primary,
      feedback: canonicalJson({ search: { ...withLabels, directory } }),
      resultBytes: primary.resultBytes + size(labels) - size(search.hits),
    };
    if (candidate.resultBytes <= budget.result && fitsPacket(input, candidate)) return candidate;
  }
  return primary;
}
export function projectKnowledgeDirectory(
  corpus: KnowledgeCorpus,
  binding: KnowledgeBinding,
  blocks: SearchResult['blocks'],
  included: ReadonlySet<string>,
  blockKey: (documentId: string, id: string) => string,
): ContextBlock[] {
  const documents = new Map(corpus.generation.documents.map((d) => [d.id, d]));
  return blocks
    .filter((b) => included.has(b.documentId + b.blockId))
    .map((b): ContextBlock => ({
      blockId: blockKey(b.documentId, b.blockId),
      artifactHash: b.artifactHash,
      kind: 'knowledge',
      label: b.path,
      required: false,
      offsetBytes: b.offsetBytes,
      lengthBytes: b.lengthBytes,
      blockType: b.blockType,
      sectionPath: b.sectionPath,
      relatedBlockIds: [b.parentId, b.previousId, b.nextId, ...b.relatedIds]
        .filter((id): id is string => !!id && included.has(b.documentId + id))
        .map((id) => blockKey(b.documentId, id)),
      ...(b.origin
        ? {
            provenance: {
              origin: b.origin,
              pdfSpans: b.pdfSpans!,
              includesSyntheticSeparator: b.includesSyntheticSeparator!,
            },
          }
        : {}),
      knowledge: { ...binding, documentId: b.documentId },
      document: (() => {
        const doc = documents.get(b.documentId)!;
        return {
          documentId: doc.id,
          collectionId: binding.collectionId,
          generationHash: binding.generationHash,
          totalBytes: doc.size,
          ...(doc.mediaType === 'application/pdf'
            ? {
                originalPdfHash: doc.origin.originalHash,
                allPagesHaveText: doc.origin.coverage.complete,
              }
            : {}),
        };
      })(),
    }));
}
export function projectKnowledgeSnippets(
  job: ContextJob,
  hits: readonly KnowledgeSnippet[],
  directory: ContextBlock[],
  blockKey: (documentId: string, id: string) => string,
): ContextReadReceipt[] {
  // Search delivers precise snippets. Only those bytes become CONTENT, never the whole hit.
  return hits.map((h) => ({
    id:
      'context-read-' +
      contextDigest([
        job.id,
        blockKey(h.documentId, h.blockId),
        h.excerptOffsetBytes,
        h.excerptBytes,
      ]).slice(0, 48),
    blockId: blockKey(h.documentId, h.blockId),
    artifactHash: h.artifactHash,
    content: h.excerpt,
    contentHash: createHash('sha256').update(h.excerpt).digest('hex'),
    offsetBytes: h.excerptOffsetBytes,
    lengthBytes: h.excerptBytes,
    document: directory.find((b) => b.blockId === blockKey(h.documentId, h.blockId))!.document!,
    ...(h.origin
      ? {
          provenance: {
            origin: h.origin,
            pdfSpans: h.pdfSpans!,
            includesSyntheticSeparator: h.includesSyntheticSeparator!,
          },
        }
      : {}),
    nextOffsetBytes:
      h.excerptOffsetBytes + h.excerptBytes < h.offsetBytes + h.lengthBytes
        ? h.excerptOffsetBytes + h.excerptBytes
        : null,
  }));
}
export function appendVisualSnippets(
  artifacts: ArtifactStore,
  job: ContextJob,
  visualHits: VisualHits,
  directory: ContextBlock[],
  snippets: ContextReadReceipt[],
) {
  for (const hit of visualHits) {
    const visual = {
      originalPdfHash: hit.originalPdfHash,
      pageIndex: hit.pageIndex,
      imageHash: hit.imageHash,
      producerOperationId: hit.operationId,
      verification: 'MODEL_TRANSCRIPTION',
      collectionId: hit.collectionId,
      documentId: hit.documentId,
      generationHash: hit.generationHash,
    };
    const block: ContextBlock = {
      blockId: hit.blockId,
      artifactHash: hit.artifactHash,
      kind: 'visual-transcription',
      label: `PDF page ${hit.pageIndex + 1}`,
      offsetBytes: 0,
      lengthBytes: Buffer.byteLength(hit.content),
      required: false,
      visual,
    };
    directory.push(block);
    const page = readContextRange(artifacts, block, 0, 4096);
    snippets.push({
      id: 'context-read-' + contextDigest([job.id, hit.blockId, 0, page.lengthBytes]).slice(0, 48),
      blockId: hit.blockId,
      artifactHash: hit.artifactHash,
      ...page,
      visual,
    });
  }
}
