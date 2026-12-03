import { z } from 'zod';
const Id = z.string().min(1).max(160);
export const ReadingPlanActionSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('START'),
    collectionId: Id,
    documentId: Id,
    visual: z.enum(['AUTO', 'ALL_PAGES']),
    purpose: z.string().trim().min(1).max(1000),
  }),
  z.strictObject({
    action: z.literal('STOP'),
    planId: Id,
    reason: z.string().trim().min(1).max(1000),
  }),
  z.strictObject({ action: z.literal('RESUME'), planId: Id }),
]);
export const ReadingUnitAnalysisSchema = z.strictObject({
  planId: Id,
  unitId: Id,
  status: z.enum(['ANALYZED', 'UNRESOLVED', 'NEEDS_VISUAL']),
  note: z.string().trim().min(1).max(2048),
  terms: z
    .array(
      z.strictObject({ name: z.string().min(1).max(100), definition: z.string().min(1).max(1000) }),
    )
    .max(16),
  formulas: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(100),
        expression: z.string().min(1).max(1000),
        units: z.string().max(500),
      }),
    )
    .max(16),
  dependencies: z
    .array(z.strictObject({ unitId: Id, relation: z.string().min(1).max(500) }))
    .max(16),
});
export type ReadingPlanAction = z.infer<typeof ReadingPlanActionSchema>;
export type ReadingUnitAnalysis = z.infer<typeof ReadingUnitAnalysisSchema>;
export interface ReadingPlanUnit {
  id: string;
  kind: 'TEXT' | 'VISION';
  pageIndex: number | null;
  artifactHash: string;
  offsetBytes: number;
  lengthBytes: number;
  order: number;
  blockType: string;
  requiresVisual: boolean;
  delivered: boolean;
  status: 'NOT_ATTEMPTED' | 'DELIVERED' | 'ANALYZED' | 'UNRESOLVED' | 'NEEDS_VISUAL' | 'FAILED';
  operationId?: string;
  sourceReadId?: string;
  note?: string;
}
export interface ReadingPlan {
  id: string;
  consumerKey: string;
  consumer: import('./context-management.js').ContextConsumerRef;
  authorizationVersion: number;
  generationHash: string;
  collectionId: string;
  documentId: string;
  artifactHash: string;
  originalPdfHash: string | null;
  totalPages: number | null;
  purpose: string;
  state: 'ACTIVE' | 'WAITING_ANALYSIS' | 'NEEDS_ATTENTION' | 'COMPLETE' | 'STOPPED' | 'STALE';
  revision: number;
  units: ReadingPlanUnit[];
  analyses: Array<ReadingUnitAnalysis & { operationId: string }>;
  reason: string | null;
}
