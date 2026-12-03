import { z } from 'zod';
import { ContextConsumerRefSchema } from '../../contracts/src/context-management.js';
import { ReadingAnalysisSchema } from '../../contracts/src/context-reading.js';
import { ReadingUnitAnalysisSchema } from '../../contracts/src/reading-plan.js';
import { Id, Hash, Count, Text } from './retention-context-sources.js';
import { referencedArtifacts, retentionResult } from './retention-user-common.js';

export const ReadingUnitSchema = z.strictObject({
  id: Id,
  kind: z.enum(['TEXT', 'VISION']),
  pageIndex: Count.nullable(),
  artifactHash: Hash,
  offsetBytes: Count,
  lengthBytes: Count,
  order: Count,
  blockType: Text,
  requiresVisual: z.boolean(),
  delivered: z.boolean(),
  status: z.enum([
    'NOT_ATTEMPTED',
    'DELIVERED',
    'ANALYZED',
    'UNRESOLVED',
    'NEEDS_VISUAL',
    'FAILED',
  ]),
  operationId: Id.optional(),
  sourceReadId: Id.optional(),
  note: Text.optional(),
});
const PlanState = z.enum([
  'ACTIVE',
  'WAITING_ANALYSIS',
  'NEEDS_ATTENTION',
  'COMPLETE',
  'STOPPED',
  'STALE',
]);
const Unit = ReadingUnitSchema;
const Analysis = ReadingUnitAnalysisSchema.extend({ operationId: Id });
const Plan = z.strictObject({
  id: Id,
  consumerKey: Id,
  consumer: ContextConsumerRefSchema,
  authorizationVersion: Count,
  generationHash: Hash,
  collectionId: Id,
  documentId: Id,
  artifactHash: Hash,
  originalPdfHash: Hash.nullable(),
  totalPages: Count.nullable(),
  purpose: Text,
  state: PlanState,
  revision: Count,
  units: z.array(Unit),
  analyses: z.array(Analysis),
  reason: Text.nullable(),
});
const Reading = z.strictObject({
  id: Id,
  taskId: Id,
  runId: Id,
  scopeId: Id.nullable(),
  consumer: Id,
  authorizationVersion: Count,
  artifactHash: Hash,
  documentId: Id,
  totalBytes: Count,
  originalPdfHash: Hash.nullable(),
  allPagesHaveText: z.boolean(),
  delivered: z.array(z.tuple([Count, Count])),
  analyses: z.array(ReadingAnalysisSchema.extend({ operationId: Id })),
  deliveredBytes: Count,
  coverageComplete: z.boolean(),
  analysisReportedComplete: z.boolean(),
});
export const CONTEXT_READING_RECORD_KINDS = [
  'context-reading',
  'context-reading-plan',
  'context-reading-consumer',
  'context-reading-operation',
] as const;
export function contextReadingRecordRetention(kind: string, _id: string, raw: unknown) {
  if (kind === 'context-reading') {
    const value = Reading.parse(raw);
    return retentionResult(
      referencedArtifacts(value, [
        ['artifactHash', 'opaque'],
        ['originalPdfHash', 'opaque'],
        ['analyses.*.artifactHash', 'opaque'],
      ]),
    );
  }
  if (kind === 'context-reading-plan') {
    const value = Plan.parse(raw);
    return retentionResult(
      referencedArtifacts(value, [
        ['generationHash', 'knowledge-generation'],
        ['artifactHash', 'opaque'],
        ['originalPdfHash', 'opaque'],
        ['units.*.artifactHash', 'opaque'],
      ]),
    );
  }
  if (kind === 'context-reading-consumer') {
    z.strictObject({ runId: Id, consumer: Id }).parse(raw);
    return retentionResult();
  }
  if (kind === 'context-reading-operation') {
    const value = z.strictObject({ ids: z.array(Id) }).parse(raw);
    return retentionResult(
      [],
      [],
      value.ids.map((id, index) => ({ kind: 'context-reading', id, path: `ids[${index}]` })),
    );
  }
  return undefined;
}
export function readingReportArtifactRetention(format: string, raw: unknown) {
  if (format !== 'context-reading-report') return undefined;
  const value = z
    .strictObject({
      planId: Id,
      documentId: Id,
      generationHash: Hash,
      state: PlanState,
      purpose: Text,
      units: z.array(Unit),
      analyses: z.array(Analysis),
      assurance: z.literal(
        'Recorded coverage and model analysis; not independent semantic validation',
      ),
    })
    .parse(raw);
  return retentionResult(
    referencedArtifacts(value, [
      ['generationHash', 'knowledge-generation'],
      ['units.*.artifactHash', 'opaque'],
    ]),
  );
}
