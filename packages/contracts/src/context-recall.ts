import { z } from 'zod';
export const RecallSourceSchema = z.strictObject({
  kind: z.enum(['message', 'tool', 'stage']),
  id: z.string().min(1).max(160),
  expectedArtifactHash: z.string().regex(/^[a-f0-9]{64}$/),
  offsetBytes: z.number().int().nonnegative(),
  maxBytes: z.number().int().min(4).max(8192),
});
export const RecallSourcesSchema = z
  .array(RecallSourceSchema)
  .max(8)
  .superRefine((requests, ctx) => {
    const ids = requests.map((r) => r.kind + ':' + r.id);
    if (new Set(ids).size !== ids.length)
      ctx.addIssue({ code: 'custom', message: 'Use one byte range per source per turn' });
  });
export type RecallSource = z.infer<typeof RecallSourceSchema>;
export const SourceRecallPageSchema = z.strictObject({
  kind: z.enum(['message', 'tool', 'stage']),
  id: z.string(),
  artifactHash: z.string(),
  offsetBytes: z.number().int().nonnegative(),
  lengthBytes: z.number().int().nonnegative(),
  nextOffsetBytes: z.number().int().nonnegative().nullable(),
  content: z.string(),
  contentHash: z.string(),
});
export type SourceRecallPage = z.infer<typeof SourceRecallPageSchema>;
