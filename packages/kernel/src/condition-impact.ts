import { z } from 'zod';
import { canonicalJson } from '../../contracts/src/index.js';
import {
  ChangeImpactInputSchema,
  type ChangeImpact,
} from '../../contracts/src/runtime-learning.js';

/** The first finite dependency model: raw numeric records and explicit aggregates. */
export const ObservationSchema = z
  .strictObject({
    observationId: z.string().min(1),
    quantity: z.string().min(1),
    unit: z.string().min(1),
    programHash: z.string().regex(/^[a-f0-9]{64}$/),
    environmentHash: z.string().regex(/^[a-f0-9]{64}$/),
    records: z
      .array(z.strictObject({ id: z.string().min(1), value: z.number().finite() }))
      .max(10000)
      .optional(),
    aggregate: z
      .strictObject({
        metric: z.enum(['COUNT', 'SUM', 'MEAN', 'P95_NEAREST_RANK']),
        value: z.number().finite(),
        recordIds: z.array(z.string().min(1)).min(1).max(10000),
      })
      .optional(),
  })
  .superRefine((v, c) => {
    if (!!v.records === !!v.aggregate)
      c.addIssue({ code: 'custom', message: 'Choose raw records or an aggregate' });
    const ids = v.records?.map((r) => r.id) ?? v.aggregate?.recordIds ?? [];
    if (new Set(ids).size !== ids.length)
      c.addIssue({ code: 'custom', message: 'Duplicate observation record' });
  });
export function assessChange(raw: unknown): ChangeImpact {
  const {
    previous: p,
    target: t,
    sourceReadable,
    rawSourceAvailable,
  } = ChangeImpactInputSchema.parse(raw);
  const result = (
    disposition: ChangeImpact['disposition'],
    action: ChangeImpact['action'],
    reason: string,
  ): ChangeImpact => ({
    disposition,
    action,
    reason,
    observationId: p.observationId,
    createsObservation: false,
  });
  if (p.programHash !== t.programHash || p.environmentHash !== t.environmentHash)
    return result('MISSING_OBSERVATION', 'NEW_EXECUTION', 'PROGRAM_OR_ENVIRONMENT_CHANGED');
  if (p.quantity !== t.quantity || p.unit !== t.unit)
    return result('MISSING_OBSERVATION', 'NEW_EXECUTION', 'MEASUREMENT_DEFINITION_CHANGED');
  if (!sourceReadable) return result('UNRESOLVED', 'READ_EXISTING', 'SOURCE_NOT_AVAILABLE');
  const sameRecords =
    canonicalJson([...p.recordIds].sort()) === canonicalJson([...t.recordIds].sort());
  const sameSource =
    p.source.objectId === t.source.objectId && p.source.version === t.source.version;
  if (sameSource && sameRecords && p.metric === t.metric && p.observationId === t.observationId)
    return result('PRESERVED', 'REUSE', 'OBSERVATION_AND_REQUESTED_QUANTITY_UNCHANGED');
  if (rawSourceAvailable)
    return result('RECOMPUTE', 'REINTERPRET', 'ORIGINAL_RECORDS_COVER_REQUEST');
  return result(
    'MISSING_OBSERVATION',
    'NEW_EXECUTION',
    'AGGREGATE_DOES_NOT_DETERMINE_REQUESTED_QUANTITY',
  );
}
export function measureRecords(
  values: number[],
  metric: 'COUNT' | 'SUM' | 'MEAN' | 'P95_NEAREST_RANK',
) {
  if (!values.length) throw new Error('OBSERVATION_RECORDS_EMPTY');
  if (metric === 'COUNT') return values.length;
  if (metric === 'P95_NEAREST_RANK')
    return [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!;
  const sum = values.reduce((a, b) => a + b, 0);
  return metric === 'MEAN' ? sum / values.length : sum;
}
