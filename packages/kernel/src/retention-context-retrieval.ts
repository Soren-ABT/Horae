import { z } from 'zod';
import { RealModelBindingSchema } from '../../contracts/src/model-execution.js';
import { PdfOriginSchema, PdfTextSpanSchema } from '../../contracts/src/pdf.js';
import {
  BLOCK_INDEX_VERSION,
  CHUNKER_VERSION,
  LEGACY_CHUNKER_VERSION,
} from '../../knowledge/src/text-blocks.js';
import { Id, Hash, Count, Text } from './retention-context-sources.js';
import { referencedArtifacts, retentionResult } from './retention-user-common.js';

const Embedding = z.strictObject({
  dimensions: Count,
  version: Id,
  normalization: z.literal('L2'),
  sendInputType: z.literal(true).optional(),
});
const Index = z.strictObject({
  id: Id,
  calls: z.array(Id),
  indexedBytes: Count,
  startedAt: Count,
  status: z.enum(['BUILDING', 'READY', 'WAITING_RECOVERY', 'INTERRUPTED', 'FAILED']),
  generationHash: Hash.optional(),
  authorizationHash: Hash.optional(),
  modelBinding: RealModelBindingSchema.optional(),
  embedding: Embedding.optional(),
  chunkerVersion: z.enum([CHUNKER_VERSION, LEGACY_CHUNKER_VERSION]).optional(),
  blocks: Count.optional(),
  planPages: z.array(Hash).optional(),
  cursor: Count.optional(),
  manifestHash: Hash.nullable().optional(),
  reason: Text.nullable().optional(),
  completedOperations: z.array(Id).optional(),
  elapsedMs: Count.optional(),
  completedAt: Count.optional(),
});
const Provenance = {
  origin: PdfOriginSchema.optional(),
  pdfSpans: z.array(PdfTextSpanSchema).optional(),
  includesSyntheticSeparator: z.boolean().optional(),
};
const Block = z.strictObject({
  blockId: Id,
  artifactHash: Hash,
  contentHash: Hash,
  offsetBytes: Count,
  lengthBytes: Count,
  startLine: Count,
  endLine: Count,
  blockType: z.enum(['heading', 'paragraph', 'code', 'table', 'formula']),
  sectionPath: z.array(Text),
  parentId: Id.nullable(),
  previousId: Id.nullable(),
  nextId: Id.nullable(),
  relatedIds: z.array(Id),
  documentId: Id,
  path: Text,
  title: Text,
  ...Provenance,
});
const Hit = Block.extend({
  score: z.number(),
  excerpt: Text,
  excerptOffsetBytes: Count,
  excerptBytes: Count,
  excerptStartLine: Count,
  excerptEndLine: Count,
});
const SearchResult = z.strictObject({
  indexVersion: z.enum(['unicode-block-bm25-v2', BLOCK_INDEX_VERSION]),
  scannedBytes: Count,
  blocks: z.array(Block),
  hits: z.array(Hit),
});
function searchEdges(raw: unknown) {
  const value = SearchResult.parse(raw);
  return referencedArtifacts(value, [
    ['blocks.*.artifactHash', 'opaque'],
    ['hits.*.artifactHash', 'opaque'],
    ['blocks.*.origin.originalHash', 'opaque'],
    ['hits.*.origin.originalHash', 'opaque'],
    ['blocks.*.origin.extractionHash', 'pdf-extraction'],
    ['hits.*.origin.extractionHash', 'pdf-extraction'],
    ['blocks.*.pdfSpans.*.pageTextHash', 'opaque'],
    ['hits.*.pdfSpans.*.pageTextHash', 'opaque'],
  ]);
}
export const CONTEXT_RETRIEVAL_RECORD_KINDS = [
  'context-semantic-index',
  'context-semantic-vector',
  'context-shared-index',
  'context-hybrid-result',
  'context-lexical-result',
  'context-hybrid-lookup',
] as const;
export function contextRetrievalRecordRetention(kind: string, _id: string, raw: unknown) {
  if (kind === 'context-semantic-index') {
    const value = Index.parse(raw);
    return retentionResult(
      referencedArtifacts(value, [
        ['generationHash', 'knowledge-generation'],
        ['manifestHash', 'context-retrieval-manifest'],
        ['planPages.*', 'opaque'],
      ]),
    );
  }
  if (kind === 'context-semantic-vector') {
    const value = z
      .strictObject({
        id: Id.optional(),
        indexId: Id.optional(),
        blockId: Id.optional(),
        vectorHash: Hash,
        operationId: Id,
      })
      .parse(raw);
    return retentionResult(referencedArtifacts(value, [['vectorHash', 'context-vector']]));
  }
  if (kind === 'context-shared-index') {
    const value = z.strictObject({ indexId: Id, manifestHash: Hash }).parse(raw);
    return retentionResult(
      referencedArtifacts(value, [['manifestHash', 'context-retrieval-manifest']]),
    );
  }
  if (kind === 'context-hybrid-result') {
    const current = z
      .strictObject({
        result: z.strictObject({ version: z.literal(2), queryVectorHash: Hash }),
        indexId: Id,
        queryOperationId: Id,
        createdAt: Count,
      })
      .safeParse(raw);
    if (current.success)
      return retentionResult(
        referencedArtifacts(current.data, [['result.queryVectorHash', 'context-vector']]),
        [],
        [{ kind: 'context-semantic-index', id: current.data.indexId, path: 'indexId' }],
      );
    const value = z
      .strictObject({ result: SearchResult, indexId: Id, queryOperationId: Id, createdAt: Count })
      .parse(raw);
    return retentionResult(searchEdges(value.result));
  }
  if (kind === 'context-lexical-result') {
    const value = z.strictObject({ result: SearchResult }).parse(raw);
    return retentionResult(searchEdges(value.result));
  }
  if (kind === 'context-hybrid-lookup') {
    const value = z.strictObject({ resultKey: Id }).parse(raw);
    return retentionResult(
      [],
      [],
      [{ kind: 'context-hybrid-result', id: value.resultKey, path: 'resultKey' }],
    );
  }
  return undefined;
}
export function contextRetrievalArtifactRetention(format: string, raw: unknown) {
  if (format === 'context-vector') {
    z.array(z.number().finite()).min(1).parse(raw);
    return retentionResult();
  }
  if (format !== 'context-retrieval-manifest') return undefined;
  const value = z
    .strictObject({
      indexId: Id,
      generationHash: Hash,
      model: RealModelBindingSchema,
      embedding: Embedding,
      packed: z.array(Hash).optional(),
      blocks: z.array(
        z.strictObject({
          blockId: Id,
          artifactHash: Hash,
          contentHash: Hash.optional(),
          offsetBytes: Count,
          lengthBytes: Count,
          vectorHash: Hash,
        }),
      ),
    })
    .parse(raw);
  return retentionResult(
    referencedArtifacts(value, [
      ['generationHash', 'knowledge-generation'],
      ['blocks.*.artifactHash', 'opaque'],
      ['blocks.*.vectorHash', 'context-vector'],
      ['packed.*', 'opaque'],
    ]),
  );
}
