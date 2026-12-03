import { createHash } from 'node:crypto';

import {
  type ContextBlock,
  type ContextJob,
  type ContextReadReceipt,
} from '../../contracts/src/context-management.js';
import type { KnowledgeBinding } from '../../contracts/src/knowledge.js';

import type { ArtifactStore } from '../../storage/src/index.js';
import { KnowledgeCorpus } from '../../knowledge/src/corpus.js';

import { contextDigest, readContextRange } from './context-candidates.js';

import { ContextRetrievalAuthority } from './context-retrieval.js';
import { ContextDocumentAuthority } from './context-documents.js';

type SearchResult = ReturnType<ContextRetrievalAuthority['result']>;
type VisualHits = ReturnType<ContextDocumentAuthority['search']>;
export function projectKnowledgeDirectory(
  corpus: KnowledgeCorpus,
  binding: KnowledgeBinding,
  blocks: SearchResult['blocks'],
  included: ReadonlySet<string | null | undefined>,
  blockKey: (id: string) => string,
): ContextBlock[] {
  return blocks
    .filter((b) => included.has(b.blockId))
    .map((b): ContextBlock => ({
      blockId: blockKey(b.blockId),
      artifactHash: b.artifactHash,
      kind: 'knowledge',
      label: b.path,
      required: false,
      offsetBytes: b.offsetBytes,
      lengthBytes: b.lengthBytes,
      blockType: b.blockType,
      sectionPath: b.sectionPath,
      relatedBlockIds: [b.parentId, b.previousId, b.nextId, ...b.relatedIds]
        .filter((id): id is string => !!id && included.has(id))
        .map(blockKey),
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
        const doc = corpus.generation.documents.find((d) => d.id === b.documentId)!;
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
  hits: SearchResult['hits'],
  directory: ContextBlock[],
  blockKey: (id: string) => string,
): ContextReadReceipt[] {
  // Search delivers precise snippets. Only those bytes become CONTENT, never the whole hit.
  return hits.map((h) => ({
    id:
      'context-read-' +
      contextDigest([job.id, blockKey(h.blockId), h.excerptOffsetBytes, h.excerptBytes]).slice(
        0,
        48,
      ),
    blockId: blockKey(h.blockId),
    artifactHash: h.artifactHash,
    content: h.excerpt,
    contentHash: createHash('sha256').update(h.excerpt).digest('hex'),
    offsetBytes: h.excerptOffsetBytes,
    lengthBytes: h.excerptBytes,
    document: directory.find((b) => b.blockId === blockKey(h.blockId))!.document!,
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
