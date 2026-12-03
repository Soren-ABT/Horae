import { z } from 'zod';
import { SessionTitleSchema } from './protocol-primitives.js';
import { MAX_BUDGET_UNITS } from './limits.js';
import { ModelGetSchema, type RealModelBinding } from './model-execution.js';
import { PriceProfileSchema, type PriceProfile } from './pricing.js';
import type { BillingResult } from './pricing.js';
import type { OperationStatus } from './index.js';

/** Public prices are user declarations, never evidence of a verified provider tariff. */
export const PublicPriceProfileSchema = PriceProfileSchema.superRefine((profile, context) => {
  if (profile.provenance.kind !== 'user-configured')
    context.addIssue({
      code: 'custom',
      path: ['provenance', 'kind'],
      message: 'Desktop prices must be explicitly user-configured',
    });
  if (profile.inputTokenCeiling < 1 || profile.outputTokenCeiling < 1)
    context.addIssue({
      code: 'custom',
      message: 'Input and output token ceilings must be positive',
    });
});
export const CreateModelTaskInputSchema = z
  .strictObject({
    connectionId: ModelGetSchema.shape.taskId,
    connectionRevision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    title: SessionTitleSchema.optional(),
    budgetMicroUsd: z.number().int().min(0).max(MAX_BUDGET_UNITS),
    maxOutputTokens: z.number().int().min(1).max(1_000_000),
    priceProfile: PublicPriceProfileSchema,
  })
  .superRefine((input, context) => {
    if (input.maxOutputTokens > input.priceProfile.outputTokenCeiling)
      context.addIssue({
        code: 'custom',
        path: ['maxOutputTokens'],
        message: 'Output cap exceeds the declared pricing allocation',
      });
  });
export type CreateModelTaskInput = z.infer<typeof CreateModelTaskInputSchema>;
export const ControlModelCreateInputSchema = CreateModelTaskInputSchema.safeExtend({
  id: ModelGetSchema.shape.taskId,
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  taskId: ModelGetSchema.shape.taskId,
  title: z.string().trim().min(1).max(512),
  prompt: z.string().min(1).max(8192),
});
export interface ModelTaskPlanRecord {
  taskId: string;
  kind: 'reasoning-certificate';
  prompt: string;
  modelBinding: RealModelBinding;
  priceProfile: PriceProfile;
  maxOutputTokens: number;
  reservation: {
    reserveMicroUsd: number;
    profileHash: string;
    unit: 'microUSD' | 'modelCalls';
    guarantee: 'internal-allocation';
    externalValidationRequired: true;
  };
}
export interface ModelTaskPlan extends ModelTaskPlanRecord {
  execution: null | {
    operationId: string;
    status: OperationStatus;
    requestArtifactHash: string;
    streamArtifactHash: string | null;
    candidateArtifactHash: string | null;
    reason: string | null;
    /** Null means no provider-native billing result has yet been recorded. */
    billing: BillingResult | null;
  };
}
