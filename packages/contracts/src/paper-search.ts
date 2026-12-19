import { z } from 'zod';
import { IdentifierSchema as Id } from './index.js';
import { Sha256HexSchema } from './protocol-primitives.js';

const web = z
  .string()
  .max(2048)
  .refine((text) => {
    const url = URL.parse(text);
    return url?.protocol === 'https:' && !url.username && !url.password;
  });
export const PaperSchema = z.strictObject({
  id: z.string().min(1).max(200),
  title: z.string().min(1).max(768),
  authors: z.array(z.string().min(1).max(180)).max(16),
  venue: z.string().max(256),
  year: z.number().int().min(1000).max(9999).nullable(),
  abstract: z.string().max(5000),
  url: web,
  pdf: web.nullable(),
  doi: z.string().max(200).nullable(),
  citations: z.number().int().nonnegative().nullable(),
});
export type Paper = z.infer<typeof PaperSchema>;
export const SourceEvidenceSchema = z.strictObject({
  source: z.enum(['arXiv', 'OpenAlex', 'Crossref', 'DataCite']),
  status: z.enum(['original', 'same', 'possible', 'unmatched', 'unavailable']),
  reason: z.string().max(400),
  title: z.string().max(768).optional(),
  url: web.optional(),
});
export type SourceEvidence = z.infer<typeof SourceEvidenceSchema>;
export const PaperCheckSchema = z.strictObject({
  checkedAt: z.iso.datetime(),
  sources: z.array(SourceEvidenceSchema).min(1).max(8),
  terms: z.array(z.string().max(80)).max(12),
  inTitle: z.array(z.string().max(80)).max(12),
  inAbstract: z.array(z.string().max(80)).max(12),
});
export type PaperCheck = z.infer<typeof PaperCheckSchema>;
export const PaperSearchSchema = z.strictObject({
  id: Id,
  taskId: Id,
  turnId: Id,
  createdAt: z.iso.datetime(),
  source: z.enum(['arXiv', 'OpenAlex']),
  query: z.string().min(1).max(512),
  goal: z.string().max(1600),
  total: z.number().int().nonnegative().nullable(),
  papers: z.array(PaperSchema).max(40),
  checks: z.record(z.string().regex(/^(?:[1-9]|[1-3]\d|40)$/), PaperCheckSchema).optional(),
});
export type PaperSearch = z.infer<typeof PaperSearchSchema>;
export const PaperReviewSchema = z.strictObject({
  summary: z.string().min(1).max(5000),
  assessments: z
    .array(
      z.strictObject({
        ordinal: z.number().int().min(1).max(40),
        score: z.number().int().min(0).max(100),
        reason: z.string().min(1).max(1000),
      }),
    )
    .max(40),
});
export type PaperReview = z.infer<typeof PaperReviewSchema>;
export const PaperSelectionSchema = z.strictObject({
  taskId: Id,
  searchId: Id,
  ordinal: z.number().int().min(1).max(40),
});
export type PaperSelection = z.infer<typeof PaperSelectionSchema>;
export const PaperStageSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((s) => !/[\\/<>:"|?*\u0000-\u001f]/u.test(s) && !/^\.+$/u.test(s));
export const SavePaperSchema = PaperSelectionSchema.extend({ stage: PaperStageSchema.optional() });
export type SavePaper = z.infer<typeof SavePaperSchema>;
export const PaperLibraryRefSchema = z.strictObject({
  collectionId: Id,
  generationHash: Sha256HexSchema,
  documentId: Sha256HexSchema,
});
export type PaperLibraryRef = z.infer<typeof PaperLibraryRefSchema>;
export interface PaperReceipt {
  label: string;
  metadata: PaperLibraryRef;
  pdf: PaperLibraryRef | null;
  pdfState: 'missing' | 'available' | 'importing' | 'failed' | 'saved';
  pdfRequestId: string;
}
export interface PaperCard extends PaperSearch {
  review: PaperReview | null;
  receipts: Record<string, PaperReceipt>;
}
export interface PaperCardHeader extends Pick<
  PaperSearch,
  'id' | 'taskId' | 'turnId' | 'source' | 'query'
> {
  collections: Array<[string, number]>;
}
export const PaperHeadersQuery = z.strictObject({
  taskId: Id,
  turnIds: z.array(Id).min(1).max(160),
});
export const PaperCardsQuery = z.strictObject({
  taskId: Id,
  turnIds: z.array(Id).max(160).optional(),
  searchId: Id.optional(),
});
