import { z } from 'zod';
import { ProcedureValidationCaseSchema } from './procedures.js';
const Id = z.string().min(1).max(160),
  Hash = z.string().regex(/^[a-f0-9]{64}$/);
export const MemoryControlSchema = z.strictObject({
  taskId: Id,
  expectedRevision: z.number().int().positive(),
  action: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.enum(['ARCHIVE', 'RESTORE']),
      target: z.enum(['TASK', 'PROJECT', 'PERSONAL']),
      memoryId: Id,
      expectedVersion: Hash,
    }),
    z.strictObject({ kind: z.literal('PUBLISH_PROCEDURE'), version: Hash }),
    z.strictObject({ kind: z.literal('READ_PROCEDURE'), version: Hash }),
    z.strictObject({
      kind: z.literal('REGISTER_PROCEDURE_CASE'),
      scopeId: Id.nullable(),
      validation: ProcedureValidationCaseSchema,
    }),
    z.strictObject({
      kind: z.literal('READ_SOURCE'),
      memoryId: Id,
      memoryVersion: Hash,
      sourceIndex: z.number().int().nonnegative(),
      offsetBytes: z.number().int().nonnegative().default(0),
      maxBytes: z.number().int().min(1).max(8192).default(4096),
    }),
    z.strictObject({ kind: z.literal('CREATE_V4_POLICY') }),
    z.strictObject({ kind: z.literal('CREATE_V5_POLICY') }),
    z.strictObject({ kind: z.literal('CREATE_V6_POLICY') }),
    z.strictObject({ kind: z.literal('MAINTAIN') }),
  ]),
});
export type MemoryControl = z.infer<typeof MemoryControlSchema>;
