import { z } from 'zod';
import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { AgentMdRefSchema, AgentMdRole } from './agent-md.js';

// Hashes and section IDs only. Never duplicate private instruction bodies in a report.
export const EvaluationManualSchema = z
  .array(AgentMdRefSchema)
  .min(1)
  .max(2)
  .refine((s) => s[0]?.origin === 'builtin' && (!s[1] || s[1].origin === 'personal'));
export type EvaluationManual = z.infer<typeof EvaluationManualSchema>;
export const EvaluationExposureSchema = z.strictObject({
  operationId: z.string(),
  role: AgentMdRole.nullable(),
  signals: z.array(z.string()),
  packetBytes: z.int().nonnegative(),
  sections: z.array(
    z.strictObject({
      id: z.string(),
      reason: z.string(),
      contentHash: Hash,
    }),
  ),
});
export type EvaluationExposure = z.infer<typeof EvaluationExposureSchema>;
export const AgentMdComparisonSummarySchema = z.strictObject({
  // Each model set is its own stratum. Never claim a paired improvement across different models.
  groups: z.array(
    z.strictObject({
      models: z.array(Hash),
      architecture: z.enum(['SINGLE', 'ULTRA']),
      mode: z.string(),
      arm: z.string(),
      trials: z.int().nonnegative(),
      passed: z.int().nonnegative(),
      pending: z.int().nonnegative(),
      interrupted: z.int().nonnegative(),
      infrastructureErrors: z.int().nonnegative(),
      calls: z.int().nonnegative(),
      callsPerSuccess: z.number().nonnegative().nullable(),
      amountMicroUsd: z.int().nonnegative().nullable(),
      amountMicroUsdPerSuccess: z.number().nonnegative().nullable(),
      elapsedMs: z.number().nonnegative(),
      instructionBytes: z.number().nonnegative(),
      sections: z.array(z.string()),
    }),
  ),
  suggestions: z.array(
    z.strictObject({
      caseId: z.string(),
      arm: z.string(),
      attemptId: z.string(),
      models: z.array(Hash),
      changedSections: z.array(z.string()),
      negativeControl: z.string(),
      observed: z.string(),
      action: z.string(),
      regression: z.boolean(),
    }),
  ),
});
export type AgentMdComparisonSummary = z.infer<typeof AgentMdComparisonSummarySchema>;
