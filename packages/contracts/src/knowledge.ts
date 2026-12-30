import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
import { ProjectPathSchema, PROJECT_LIMITS } from './project.js';
import {
  PDF_LIMITS,
  PDF_KNOWLEDGE_EXTRACTOR,
  PdfOriginSchema,
  PdfTextProvenanceShape,
} from './pdf.js';

const Id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/);
const Count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const KNOWLEDGE_PROFILE = 'builtin-knowledge-mcp-v1' as const;
/** Chosen by the task actor, never part of model-supplied search arguments. */
export const KnowledgeRankingSchema = z.enum([
  'standard-v1',
  'research-v1',
  'research-v2',
  'standard-v2',
  'research-v3',
]);
export type KnowledgeRanking = z.infer<typeof KnowledgeRankingSchema>;
export const KNOWLEDGE_PROTOCOL = '2026-07-28' as const;
export const KNOWLEDGE_LIMITS = Object.freeze({
  documents: 5000,
  totalBytes: 32 * 1024 * 1024,
  resultBytes: 32768,
  readBytes: 4096,
  searchResults: 20,
  transportBytes: 128 * 1024,
  scannedBytes:
    32 * 1024 * 1024 + PDF_LIMITS.files * PDF_LIMITS.manifestBytes + PDF_LIMITS.inputManifestBytes,
});
export const TextKnowledgeDocumentSchema = z.strictObject({
  id: Hash,
  path: ProjectPathSchema,
  title: z.string().max(256),
  artifactHash: Hash,
  size: Count.max(PROJECT_LIMITS.fileBytes),
  mediaType: z.enum(['text/markdown', 'text/plain']),
  provenance: z.literal('user-imported-text'),
  extractor: z.literal('utf8-identity-v1'),
});
export const PdfKnowledgeDocumentSchema = z.strictObject({
  id: Hash,
  path: ProjectPathSchema.refine((path) => /\.pdf$/i.test(path)),
  title: z.string().max(256),
  artifactHash: Hash,
  size: Count.max(PDF_LIMITS.textBytes),
  mediaType: z.literal('application/pdf'),
  provenance: z.literal('user-imported-pdf'),
  extractor: z.literal(PDF_KNOWLEDGE_EXTRACTOR),
  origin: PdfOriginSchema,
});
export const KnowledgeDocumentSchema = z.union([
  TextKnowledgeDocumentSchema,
  PdfKnowledgeDocumentSchema,
]);
export type KnowledgeDocument = z.infer<typeof KnowledgeDocumentSchema>;
// Segments refer to distinct immutable sources, never paths, grants or model credentials.
// An omitted segment is covered by the original scan. Old generations have no directory.
export const SparseIndexSchema = z.strictObject({
  version: z.literal(1),
  segments: z
    .array(
      z.strictObject({
        hash: Hash,
        size: Count.positive().max(24 * 1024 * 1024),
        sources: z.array(Hash).min(1).max(256),
      }),
    )
    .max(KNOWLEDGE_LIMITS.documents),
});
export type SparseIndex = z.infer<typeof SparseIndexSchema>;
const generationFields = {
  kind: z.literal('knowledge-generation'),
  collectionId: Id,
  label: z.string().trim().min(1).max(256),
  createdAt: z.iso.datetime(),
  previousGenerationHash: Hash.nullable(),
  consistency: z.literal('per-file-capture'),
  indexVersion: z.enum(['unicode-bm25-v1', 'unicode-block-bm25-v2', 'unicode-block-bm25-v3']),
  sparseIndex: SparseIndexSchema.optional(),
  totalBytes: Count.max(KNOWLEDGE_LIMITS.totalBytes),
  excludedCount: Count,
  partial: z.boolean(),
};
export const KnowledgeGenerationSchema = z
  .union([
    z.strictObject({
      version: z.literal(1),
      ...generationFields,
      sourceManifestHash: Hash,
      documents: z.array(TextKnowledgeDocumentSchema).max(KNOWLEDGE_LIMITS.documents),
    }),
    z.strictObject({
      version: z.literal(2),
      ...generationFields,
      inputManifestHash: Hash,
      documents: z.array(KnowledgeDocumentSchema).max(KNOWLEDGE_LIMITS.documents),
    }),
  ])
  .superRefine((v, ctx) => {
    if (v.sparseIndex) {
      const remaining = new Set(v.documents.map((doc) => doc.artifactHash));
      let bytes = 0;
      for (const segment of v.sparseIndex.segments) {
        bytes += segment.size;
        if (bytes > 128 * 1024 * 1024 || segment.sources.some((hash) => !remaining.delete(hash))) {
          ctx.addIssue({ code: 'custom', message: 'Invalid sparse index coverage or size' });
          break;
        }
      }
    }
    if (v.documents.reduce((n, d) => n + d.size, 0) !== v.totalBytes)
      ctx.addIssue({ code: 'custom', message: 'Knowledge byte total mismatch' });
    if (
      new Set(v.documents.map((d) => d.id)).size !== v.documents.length ||
      new Set(v.documents.map((d) => d.path.toLowerCase())).size !== v.documents.length ||
      v.documents.some((d, i) => i > 0 && v.documents[i - 1]!.path >= d.path)
    )
      ctx.addIssue({ code: 'custom', message: 'Knowledge documents must be unique and sorted' });
    if (
      v.documents.some((d) => d.mediaType === 'application/pdf' && !d.origin.coverage.complete) &&
      !v.partial
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Incomplete PDF extraction cannot be published as complete',
      });
  });
export type KnowledgeGeneration = z.infer<typeof KnowledgeGenerationSchema>;
export const KnowledgeSummarySchema = z.strictObject({
  id: Id,
  label: z.string().trim().min(1).max(256),
  generationHash: Hash,
  previousGenerationHash: Hash.nullable(),
  createdAt: z.iso.datetime(),
  documentCount: Count.max(KNOWLEDGE_LIMITS.documents),
  totalBytes: Count.max(KNOWLEDGE_LIMITS.totalBytes),
  excludedCount: Count,
  partial: z.boolean(),
  profile: z.literal(KNOWLEDGE_PROFILE),
});
export type KnowledgeSummary = z.infer<typeof KnowledgeSummarySchema>;
export const KnowledgeToolCallSchema = z.discriminatedUnion('name', [
  z.strictObject({
    name: z.literal('knowledge.search'),
    arguments: z.strictObject({
      query: z
        .string()
        .trim()
        .min(1)
        .max(256)
        .refine(
          (v) =>
            new TextEncoder().encode(v).length <= 256 && !/[\x00-\x1f\x7f\p{Surrogate}]/u.test(v),
        ),
      cursor: Count.default(0),
      limit: z.number().int().min(1).max(20).default(8),
    }),
  }),
  z.strictObject({
    name: z.literal('knowledge.read'),
    arguments: z.strictObject({
      documentId: Hash,
      offsetBytes: Count.default(0),
      maxBytes: z
        .number()
        .int()
        .min(1)
        .max(KNOWLEDGE_LIMITS.readBytes)
        .default(KNOWLEDGE_LIMITS.readBytes),
    }),
  }),
]);
export type KnowledgeToolCall = z.infer<typeof KnowledgeToolCallSchema>;
export const KnowledgeSourceRefSchema = z.strictObject({
  documentId: Hash,
  path: ProjectPathSchema,
  artifactHash: Hash,
  offsetBytes: Count.optional(),
  bytesRead: Count.optional(),
  startLine: Count.min(1).optional(),
  endLine: Count.min(1).optional(),
  origin: PdfTextProvenanceShape.origin.optional(),
  pdfSpans: PdfTextProvenanceShape.pdfSpans.optional(),
  includesSyntheticSeparator: PdfTextProvenanceShape.includesSyntheticSeparator.optional(),
});
export const KnowledgeToolResultSchema = z
  .strictObject({
    collectionId: Id,
    generationHash: Hash,
    status: z.enum(['OK', 'ERROR']),
    truncated: z.boolean(),
    nextCursor: Count.nullable(),
    nextOffsetBytes: Count.nullable(),
    scannedBytes: Count.max(KNOWLEDGE_LIMITS.scannedBytes),
    sourceRefs: z.array(KnowledgeSourceRefSchema).max(20),
    payload: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('search'),
        query: z.string().max(256),
        totalMatches: Count,
        hits: z
          .array(
            z.strictObject({
              documentId: Hash,
              path: ProjectPathSchema,
              title: z.string().max(256),
              artifactHash: Hash,
              score: z.number().finite().nonnegative(),
              excerpt: z.string().max(512),
              unmatchedIdentifiers: z.array(z.string().min(1).max(256)).max(64).optional(),
              startLine: Count.min(1),
              endLine: Count.min(1),
              origin: PdfTextProvenanceShape.origin.optional(),
              pdfSpans: PdfTextProvenanceShape.pdfSpans.optional(),
              includesSyntheticSeparator:
                PdfTextProvenanceShape.includesSyntheticSeparator.optional(),
            }),
          )
          .max(20),
      }),
      z.strictObject({
        kind: z.literal('read'),
        documentId: Hash,
        path: ProjectPathSchema,
        artifactHash: Hash,
        offsetBytes: Count,
        bytesRead: Count,
        totalBytes: Count,
        content: z.string().max(4096),
        encoding: z.literal('utf8'),
        startLine: Count.min(1),
        endLine: Count.min(1),
        origin: PdfTextProvenanceShape.origin.optional(),
        pdfSpans: PdfTextProvenanceShape.pdfSpans.optional(),
        includesSyntheticSeparator: PdfTextProvenanceShape.includesSyntheticSeparator.optional(),
      }),
      z.strictObject({
        kind: z.literal('error'),
        code: z.string().min(1).max(80),
        message: z.string().min(1).max(512),
      }),
    ]),
  })
  .refine(
    (v) => new TextEncoder().encode(JSON.stringify(v)).length <= KNOWLEDGE_LIMITS.resultBytes,
  );
export type KnowledgeToolResult = z.infer<typeof KnowledgeToolResultSchema>;
export const KnowledgeBindingSchema = z.strictObject({
  collectionId: Id,
  generationHash: Hash,
  catalogHash: Hash,
  documentIds: z
    .array(Hash)
    .min(1)
    .max(5000)
    .refine(
      (ids) => ids.every((id, index) => index === 0 || ids[index - 1]! < id),
      'Document scope must be sorted and unique',
    )
    .optional(),
});
export type KnowledgeBinding = z.infer<typeof KnowledgeBindingSchema>;
export interface KnowledgeCatalog {
  profile: typeof KNOWLEDGE_PROFILE;
  protocolVersion: typeof KNOWLEDGE_PROTOCOL;
  catalogHash: string;
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
}
