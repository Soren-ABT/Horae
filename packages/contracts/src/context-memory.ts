import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';

export const MemoryConditionsSchema = z
  .array(
    z.strictObject({
      name: z.string().trim().min(1).max(100),
      value: z.string().trim().min(1).max(256),
    }),
  )
  .max(16)
  .refine((v) => new Set(v.map((c) => c.name)).size === v.length, 'Condition names must be unique');
export type MemoryConditions = z.infer<typeof MemoryConditionsSchema>;
const Text = z.string().trim().min(1).max(512);
export const MemoryDetailsSchema = z.strictObject({
  concepts: z.array(Text).max(16).optional(),
  aliases: z.array(Text).max(16).optional(),
  cues: z.array(Text).max(16).optional(),
  subgoals: z.array(Text).max(8).optional(),
  failureSignals: z.array(Text).max(8).optional(),
  recoveryHints: z.array(Text).max(8).optional(),
  bindings: z
    .array(
      z.strictObject({
        subject: Text,
        relation: Text,
        value: z.union([Text, z.number().finite(), z.boolean()]),
        unit: Text.optional(),
        quantifier: Text.optional(),
        negated: z.boolean().optional(),
        conditions: MemoryConditionsSchema.optional(),
        sourceHashes: z.array(Hash).min(1).max(8),
      }),
    )
    .max(16)
    .optional(),
  eventTime: z.string().max(128).optional(),
  validFrom: z.iso.datetime().optional(),
  validUntil: z.iso.datetime().optional(),
  occurrence: z.enum(['PLANNED', 'OBSERVED', 'UNKNOWN']).optional(),
  relations: z
    .array(
      z.strictObject({
        kind: z.enum(['CORRECTS', 'CONTRADICTS', 'SUPPLEMENTS', 'SUPPORTS']),
        memoryId: z.string().min(1).max(160),
        version: Hash,
        reason: Text,
      }),
    )
    .max(16)
    .optional(),
  preference: z
    .strictObject({
      scope: z.enum(['TASK_OVERRIDE', 'PROJECT', 'USER_DEFAULT']),
      statedBySourceHash: Hash,
    })
    .optional(),
  procedureHash: Hash.optional(),
});
export type MemoryDetails = z.infer<typeof MemoryDetailsSchema>;
export interface MemoryDependencies {
  conditions?: import('./runtime-learning.js').ConditionDependency[];
  coverage: 'SOURCE_FILES' | 'OPAQUE';
  files: Array<{
    path: string;
    artifactHash: string;
    evidence?: { kind: 'UNIQUE_CONTENT' } | { kind: 'PROJECT_READ'; resultHash: string };
  }>;
  snapshotHash: string | null;
  environmentHash: string | null;
}
export interface MemorySelectionQuery {
  query: string;
  conditions?: MemoryConditions | undefined;
  sourceHashes?: string[] | undefined;
  purpose?: 'METHOD' | 'FACT' | 'CASE' | 'COUNTEREXAMPLE' | undefined;
  includeArchived?: boolean | undefined;
}
