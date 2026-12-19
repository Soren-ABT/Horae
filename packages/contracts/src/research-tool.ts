import { z } from 'zod';
import {
  IdentifierSchema as Id,
  ArtifactHashSchema as Hash,
  RevisionSchema as Revision,
  JsonValueSchema,
  canonicalJson,
} from './index.js';
import {
  ResearchDossierRefSchema,
  ResearchUnknownCoverageSchema,
  ResearchReadUsageShape,
  ResearchSectionSchema,
  ClaimReviewSummarySchema,
} from './research.js';

export const RESEARCH_TOOL_NAMES = [
  'research.read',
  'research.propose',
  'research.patch',
  'research.check',
] as const;
export const ResearchBindingSchema = z.strictObject({
  policyRevision: Revision,
  policyArtifactHash: Hash,
});
export type ResearchBinding = z.infer<typeof ResearchBindingSchema>;
export const ResearchReadPageSchema = z.strictObject({
  taskId: Id,
  dossier: ResearchDossierRefSchema.nullable(),
  section: ResearchSectionSchema,
  items: z.array(JsonValueSchema).max(16),
  total: z.number().int().min(0).max(1024),
  nextOffset: z.number().int().min(1).max(1024).nullable(),
  freshness: z.enum(['NONE', 'CURRENT', 'STALE', 'UNAVAILABLE']),
  assurance: z.literal('research-records-not-scientific-verification'),
});
export const ResearchToolResultSchema = z
  .strictObject({
    taskId: Id,
    research: ResearchBindingSchema,
    status: z.enum(['OK', 'ERROR']),
    ...ResearchReadUsageShape,
    payload: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('page'), page: ResearchReadPageSchema }),
      z.strictObject({
        kind: z.literal('dossier'),
        dossier: ResearchDossierRefSchema,
        freshness: z.enum(['CURRENT', 'STALE']),
      }),
      z.strictObject({
        kind: z.literal('check'),
        checkId: Id,
        checkArtifactHash: Hash,
        dossier: ResearchDossierRefSchema,
        deliveryEligible: z.boolean(),
        claimReview: ClaimReviewSummarySchema.optional(),
        unknownCoverage: z.array(ResearchUnknownCoverageSchema).max(6),
      }),
      z.strictObject({
        kind: z.literal('error'),
        code: z.string().min(1).max(80),
        message: z.string().min(1).max(512),
      }),
    ]),
  })
  .superRefine((value, context) => {
    if ((value.pdfOriginalBytes === undefined) !== (value.pdfOriginalReads === undefined))
      context.addIssue({
        code: 'custom',
        message: 'PDF original read usage fields must occur together',
      });
    if ((value.status === 'ERROR') !== (value.payload.kind === 'error'))
      context.addIssue({ code: 'custom', message: 'Research result status and payload disagree' });
    if (value.payload.kind === 'page' && value.payload.page.taskId !== value.taskId)
      context.addIssue({ code: 'custom', message: 'Research page belongs to a different task' });
    if (new TextEncoder().encode(canonicalJson(value)).length > 32768)
      context.addIssue({ code: 'custom', message: 'Research tool result exceeds its allocation' });
  });
export type ResearchToolResult = z.infer<typeof ResearchToolResultSchema>;
