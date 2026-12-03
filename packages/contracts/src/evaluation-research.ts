import { z } from 'zod';
const Hash = z.string().regex(/^[a-f0-9]{64}$/),
  Id = z.string().min(1).max(160);
export const EvaluationTraceInputSchema = z.strictObject({
  taskId: Id,
  sourceHash: Hash.optional(),
  offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
  limit: z.number().int().min(1).max(100).default(20),
  expectedHash: Hash.optional(),
});
export type EvaluationTraceInput = z.infer<typeof EvaluationTraceInputSchema>;
export const EvaluationTreatmentSchema = z
  .strictObject({
    version: z.literal(1),
    arm: z.enum(['ORIGINAL', 'NOOP', 'TREATMENT']),
    scope: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('ROOT') }),
      z.strictObject({ kind: z.literal('WORKER'), scopeId: Id }),
      z.strictObject({ kind: z.literal('HANDOFF'), scopeId: Id, handoffId: Id }),
      z.strictObject({ kind: z.literal('ALL') }),
    ]),
    boundary: z.literal('SETTLED_CHECKPOINT'),
    reread: z.enum(['ALLOW_ORIGINAL', 'BLOCK_ORIGINAL']),
    targets: z
      .array(
        z.strictObject({
          kind: z.enum(['MEMORY', 'EXPERIENCE', 'SOURCE', 'HANDOFF']),
          id: Id,
          version: Hash,
          replacementHash: Hash.optional(),
        }),
      )
      .max(64),
  })
  .superRefine((v, c) => {
    if (v.arm !== 'TREATMENT' && v.targets.length)
      c.addIssue({ code: 'custom', message: 'Controls cannot alter content' });
    if (new Set(v.targets.map((t) => t.kind + ':' + t.id)).size !== v.targets.length)
      c.addIssue({ code: 'custom', message: 'Duplicate treatment target' });
  });
export type EvaluationTreatment = z.infer<typeof EvaluationTreatmentSchema>;
