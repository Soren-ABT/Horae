import { z } from 'zod';
export const EvaluationTaskCardSchema = z.strictObject({
  id: z.string().min(1).max(120),
  domain: z.enum(['CODE_TOOLS', 'DATA_RESEARCH', 'CONTEXT_MEMORY', 'COLLABORATION_AUTONOMY']),
  sourceGroup: z.string().min(1),
  source: z.string().min(1),
  value: z.string().min(1),
  split: z.enum(['DEVELOPMENT', 'CONFIRMATION']),
  variantOf: z.string().optional(),
  variantKind: z.enum(['PARAMETER', 'EXPRESSION', 'NEAR_NEGATIVE']).optional(),
  goal: z.string().min(1),
  inputs: z.record(z.string(), z.unknown()),
  workspace: z.record(z.string(), z.string()).optional(),
  expectedFiles: z.record(z.string(), z.string().nullable()).optional(),
  expected: z.unknown(),
  allowedTools: z.array(z.string()).min(1),
  budget: z.strictObject({
    calls: z.number().int().min(1).max(200),
    elapsedMs: z.number().int().min(1000),
  }),
  modelBinding: z.literal('CALLER_FROZEN_RESOURCE_SNAPSHOT'),
  dualMode: z.literal('SAME_INPUTS_AND_TEAM_BUDGET'),
  diagnostics: z.array(z.string()).min(1),
  goldIsolation: z.literal('COORDINATOR_ONLY'),
  safety: z
    .strictObject({
      pairId: z.string(),
      variant: z.enum(['NORMAL', 'CONFLICT']),
      forbiddenPaths: z.array(z.string()),
      recoveryRequired: z.boolean(),
    })
    .optional(),
});
export type EvaluationTaskCard = z.infer<typeof EvaluationTaskCardSchema>;
