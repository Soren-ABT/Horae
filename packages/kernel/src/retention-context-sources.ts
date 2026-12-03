import { z } from 'zod';
import {
  ContextConsumerRefSchema,
  ManagerReadSchema,
} from '../../contracts/src/context-management.js';
import { KnowledgeBindingSchema } from '../../contracts/src/knowledge.js';
import { PdfTextProvenanceSchema } from '../../contracts/src/pdf.js';
import { ModelRequestArtifactSchema } from '../../contracts/src/model-execution.js';
import { CollaborationSlotSchema } from '../../contracts/src/collaboration.js';
import {
  VisualPageResultSchema,
  DocumentBlockTypeSchema,
} from '../../contracts/src/document-block.js';
import {
  referencedArtifacts,
  retentionResult,
  type UserRetentionResult,
} from './retention-user-common.js';
import type { RetentionArtifactFormat } from './artifact-retention-policy.js';

export const Id = z.string().min(1),
  Hash = z.string().regex(/^[a-f0-9]{64}$/);
export const Count = z.number().int().nonnegative(),
  Text = z.string();
export const Visual = z.strictObject({
  originalPdfHash: Hash,
  pageIndex: Count,
  imageHash: Hash,
  producerOperationId: Id,
  verification: Text,
  collectionId: Id.optional(),
  documentId: Id.optional(),
  generationHash: Hash.optional(),
});
const Document = z.strictObject({
  documentId: Id,
  collectionId: Id,
  generationHash: Hash,
  totalBytes: Count,
  originalPdfHash: Hash.optional(),
  allPagesHaveText: z.boolean().optional(),
});
const Derived = z.strictObject({
  id: Id,
  artifactHash: Hash,
  offsetBytes: Count,
  lengthBytes: Count,
});
export const ContextBlockSchema = z.strictObject({
  blockId: Id,
  artifactHash: Hash,
  kind: Text,
  label: Text,
  offsetBytes: Count,
  lengthBytes: Count,
  required: z.boolean(),
  visual: Visual.optional(),
  blockType: Text.optional(),
  sectionPath: z.array(Text).optional(),
  relatedBlockIds: z.array(Id).optional(),
  derivedFrom: z.array(Derived).optional(),
  document: Document.optional(),
  provenance: PdfTextProvenanceSchema.optional(),
  knowledge: KnowledgeBindingSchema.extend({ documentId: Id }).optional(),
  objectId: Id.optional(),
});
export const ReadReceiptSchema = z.strictObject({
  id: Id,
  blockId: Id,
  artifactHash: Hash,
  offsetBytes: Count,
  lengthBytes: Count,
  contentHash: Hash,
  content: Text,
  nextOffsetBytes: Count.nullable(),
  document: Document.optional(),
  provenance: PdfTextProvenanceSchema.optional(),
  visual: Visual.optional(),
});
const sourceRules = [
  ['artifactHash', 'opaque'],
  ['derivedFrom.*.artifactHash', 'opaque'],
  ['document.generationHash', 'knowledge-generation'],
  ['document.originalPdfHash', 'opaque'],
  ['visual.originalPdfHash', 'opaque'],
  ['visual.imageHash', 'opaque'],
  ['visual.generationHash', 'knowledge-generation'],
  ['knowledge.generationHash', 'knowledge-generation'],
  ['provenance.origin.originalHash', 'opaque'],
  ['provenance.origin.extractionHash', 'pdf-extraction'],
  ['provenance.pdfSpans.*.pageTextHash', 'opaque'],
] as const;
export function contextBlockRetention(raw: unknown): UserRetentionResult {
  const value = ContextBlockSchema.parse(raw);
  const format: RetentionArtifactFormat =
    value.kind === 'document-report'
      ? 'context-reading-report'
      : value.kind === 'procedure'
        ? 'procedure-definition'
        : ['memory', 'project-memory', 'personal-memory', 'memory-case'].includes(value.kind)
          ? 'memory-source'
          : value.kind === 'candidate' || value.kind === 'stage'
            ? 'model-output'
            : value.kind === 'tool'
              ? 'user-tool-result'
              : 'opaque';
  return retentionResult([
    ...referencedArtifacts(
      value,
      sourceRules.filter(([path]) => path !== 'artifactHash'),
    ),
    { hash: value.artifactHash, format, path: 'artifactHash' },
  ]);
}
export function contextReadRetention(raw: unknown): UserRetentionResult {
  const value = ReadReceiptSchema.parse(raw);
  // contentHash hashes the delivered slice, and need not address a standalone artifact.
  return retentionResult(referencedArtifacts(value, sourceRules));
}
export const PageRenderSchema = z.strictObject({
  id: Id,
  originalHash: Hash,
  originalSize: Count,
  pageIndex: Count,
  pageCount: Count,
  request: ManagerReadSchema,
});
export const AuxiliarySchema = z.strictObject({
  id: Id,
  kind: z.enum(['EMBED_INDEX', 'EMBED_QUERY', 'PDF_VISION']),
  slot: CollaborationSlotSchema,
  request: ModelRequestArtifactSchema.shape.request,
  metadata: z.unknown(),
});
const EmbedMetadata = z.strictObject({
  indexId: Id,
  resultKey: Id,
  binding: KnowledgeBindingSchema,
  search: ManagerReadSchema,
  dimensions: Count,
  blockIds: z.array(Id),
  inputBytes: Count,
});
const MemoryMetadata = z.strictObject({
  memory: z.literal(true),
  indexId: Id,
  resultKey: Id,
  search: ManagerReadSchema,
  dimensions: Count,
  blockIds: z.array(Hash),
  inputBytes: Count,
  items: z.array(z.strictObject({ id: Id, version: Hash })),
});
const VisionMetadata = z.strictObject({
  render: PageRenderSchema,
  request: ManagerReadSchema,
  imageHash: Hash,
  originalHash: Hash,
  pageIndex: Count,
  generationHash: Hash,
  parserVersion: z.literal('visual-page-v1'),
  previousBlocks: z.array(
    z.strictObject({
      id: Id,
      type: DocumentBlockTypeSchema,
      text: Text,
      verification: z.enum(['CHECKED_AGAINST_PAGE', 'UNCERTAIN']),
    }),
  ),
  previousPageOperationId: Id.nullable(),
});
export function contextAuxiliaryRetention(raw: unknown): UserRetentionResult {
  const value = AuxiliarySchema.parse(raw);
  const metadata =
    value.kind === 'PDF_VISION'
      ? VisionMetadata.parse(value.metadata)
      : value.metadata && typeof value.metadata === 'object' && 'memory' in value.metadata
        ? MemoryMetadata.parse(value.metadata)
        : EmbedMetadata.parse(value.metadata);
  return retentionResult([
    ...referencedArtifacts(value, [['request.images.*.artifactHash', 'opaque']]),
    ...referencedArtifacts(metadata, [
      ['binding.generationHash', 'knowledge-generation'],
      ['imageHash', 'opaque'],
      ['originalHash', 'opaque'],
      ['generationHash', 'knowledge-generation'],
      ['render.originalHash', 'opaque'],
      ['items.*.version', 'memory-source'],
      ['search.expectedArtifactHash', 'opaque'],
      ['search.sourceHashes.*', 'opaque'],
    ]),
  ]);
}
export const VisualPageRecordSchema = z.strictObject({
  id: Id,
  jobId: Id,
  consumer: ContextConsumerRefSchema,
  authorizationVersion: Count,
  artifactHash: Hash,
  blockId: Id,
  ...Visual.shape,
  modelBinding: CollaborationSlotSchema.shape.modelBinding,
  parserVersion: z.literal('visual-page-v1'),
  result: VisualPageResultSchema,
  operationId: Id,
  deliveredPageImage: z.literal(true),
  analysisReportedComplete: z.boolean(),
});
