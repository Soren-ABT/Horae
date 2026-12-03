import { z } from 'zod';
import { IdentifierSchema as Id, ArtifactHashSchema as Hash } from './index.js';
import { KnowledgeSummarySchema } from './knowledge.js';
import {
  PdfOcrSourceSchema,
  PdfOriginSchema,
  PdfTextSpanSchema,
  PdfPageStatusSchema,
  PDF_LIMITS,
} from './pdf.js';

const Count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Revision = Count.min(1);
export const KnowledgeDocumentScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('LIBRARY') }),
  z.strictObject({ kind: z.literal('TASK'), taskId: Id, expectedAuthorizationVersion: Revision }),
  z.strictObject({ kind: z.literal('ATTACHMENT'), requestId: Id, manifestHash: Hash, itemId: Id }),
]);
export const KnowledgeDocumentIdentityShape = {
  collectionId: Id,
  generationHash: Hash,
  documentId: Hash,
};
export const GetKnowledgeDocumentInputSchema = z.strictObject({
  ...KnowledgeDocumentIdentityShape,
  scope: KnowledgeDocumentScopeSchema,
});
export const GetKnowledgeDocumentTextPageInputSchema = GetKnowledgeDocumentInputSchema.extend({
  offsetBytes: Count.default(0),
  maxBytes: z.number().int().min(4).max(16384).default(16384),
  /** Offset remains absolute in the aggregate; this additionally clamps reads to one physical page. */
  pageIndex: z
    .number()
    .int()
    .min(0)
    .max(PDF_LIMITS.pages - 1)
    .optional(),
});
export const KnowledgeDocumentTextPageSchema = z.strictObject({
  ...KnowledgeDocumentIdentityShape,
  artifactHash: Hash,
  totalBytes: Count.max(PDF_LIMITS.textBytes),
  offsetBytes: Count,
  bytesRead: Count.max(16384),
  nextOffsetBytes: Count.nullable(),
  content: z.string(),
  contentHash: Hash,
  encoding: z.literal('utf8'),
  origin: PdfOriginSchema.optional(),
  pdfSpans: z.array(PdfTextSpanSchema).max(PDF_LIMITS.pages).optional(),
  includesSyntheticSeparator: z.boolean().optional(),
});
export type KnowledgeDocumentTextPage = z.infer<typeof KnowledgeDocumentTextPageSchema>;
export const GetKnowledgePdfPageInputSchema = GetKnowledgeDocumentInputSchema.extend({
  pageIndex: z
    .number()
    .int()
    .min(0)
    .max(PDF_LIMITS.pages - 1),
});
export const KnowledgePdfPageSchema = z.strictObject({
  ...KnowledgeDocumentIdentityShape,
  originalHash: Hash,
  extractionHash: Hash,
  pageIndex: z
    .number()
    .int()
    .min(0)
    .max(PDF_LIMITS.pages - 1),
  pageCount: z.number().int().min(1).max(PDF_LIMITS.pages),
  pageLabel: z.string().max(128).optional(),
  extractionStatus: PdfPageStatusSchema,
  recognition: PdfOcrSourceSchema.optional(),
  textRange: z.strictObject({
    startBytes: Count,
    endBytes: Count,
    textArtifactHash: Hash.nullable(),
  }),
  renderProfileHash: Hash,
  image: z.strictObject({
    dataUrl: z
      .string()
      .startsWith('data:image/jpeg;base64,')
      .max(2 * 1024 * 1024),
    artifactHash: Hash,
    width: z.number().int().min(1).max(2000),
    height: z.number().int().min(1).max(2000),
  }),
  assurance: z.literal('frozen-pdf-page-render-not-semantic-verification'),
});
export type KnowledgePdfPage = z.infer<typeof KnowledgePdfPageSchema>;
export const ImportKnowledgePdfsInputSchema = z.strictObject({ requestId: Id });
export const GetKnowledgePdfImportInputSchema = z.strictObject({ requestId: Id });
export const ControlKnowledgePdfImportInputSchema = GetKnowledgePdfImportInputSchema.extend({
  expectedRevision: Revision,
});
export const ListKnowledgePdfImportsInputSchema = z
  .strictObject({
    offset: Count.default(0),
    limit: z.number().int().min(1).max(20).default(10),
  })
  .default({ offset: 0, limit: 10 });
export const PdfImportStateSchema = z.enum([
  'CAPTURING',
  'CAPTURED',
  'PARSING',
  'CANCELLING',
  'RECOVERY_REQUIRED',
  'READY',
  'FAILED',
  'CANCELLED',
]);
export const KnowledgePdfImportSchema = z.strictObject({
  requestId: Id,
  revision: Revision,
  state: PdfImportStateSchema,
  label: z.string().min(1).max(256),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  sources: z
    .array(
      z.strictObject({
        index: Count.max(PDF_LIMITS.files - 1),
        fileName: z.string().min(1).max(256),
        state: z.enum(['PENDING', 'CAPTURED', 'PARSED', 'FAILED']),
        originalHash: Hash.optional(),
        originalSize: Count.max(PDF_LIMITS.originalBytes).optional(),
        diagnostics: z.array(z.string().min(1).max(512)).max(16),
      }),
    )
    .min(1)
    .max(PDF_LIMITS.files),
  attempts: Count.max(3),
  profileHash: Hash,
  collection: KnowledgeSummarySchema.nullable(),
  diagnostics: z.array(z.string().min(1).max(512)).max(16),
  allowedActions: z.strictObject({ cancel: z.boolean(), resume: z.boolean() }),
});
export type KnowledgePdfImport = z.infer<typeof KnowledgePdfImportSchema>;
export interface KnowledgePdfImportsPage {
  items: KnowledgePdfImport[];
  total: number;
  nextOffset: number | null;
}
