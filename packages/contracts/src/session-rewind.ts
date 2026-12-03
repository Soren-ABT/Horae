import { z } from 'zod';
import { BudgetUnitsSchema, IdentifierSchema, RevisionSchema } from './index.js';

export const WorkspaceCheckpointSchema = z.strictObject({
  workspaceId: IdentifierSchema,
  revisionHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type WorkspaceCheckpoint = z.infer<typeof WorkspaceCheckpointSchema>;

const sequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const ReadSessionCheckpointsSchema = z.strictObject({
  taskId: IdentifierSchema,
  afterSequence: sequence.optional(),
});
export const RewindSessionFilesSchema = z.strictObject({
  requestId: IdentifierSchema,
  expectedRevision: RevisionSchema,
  beforeSequence: sequence,
});

export const RewindSessionRequestSchema = z.discriminatedUnion('scope', [
  RewindSessionFilesSchema.extend({ scope: z.literal('files') }),
  RewindSessionFilesSchema.extend({
    scope: z.enum(['conversation', 'both']),
    continuationId: IdentifierSchema.optional(),
    budgetLimit: BudgetUnitsSchema.optional(),
  }),
]);

export const RewindSessionTargetSchema = z.strictObject({
  taskId: IdentifierSchema,
  request: RewindSessionRequestSchema,
});
