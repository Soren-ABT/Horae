import { Sha256HexSchema as Hash, RevisionSchema as Revision } from './protocol-primitives.js';
import { z } from 'zod';
import { ModelGetSchema, RealModelBindingSchema } from './model-execution.js';
import { PublicPriceProfileSchema } from './model-task-plan.js';

const Id = ModelGetSchema.shape.taskId;
export const CollaborationModelInputSchema = z
  .strictObject({
    connectionId: Id,
    connectionRevision: Revision,
    priceProfile: PublicPriceProfileSchema,
    maxOutputTokens: z.number().int().min(1).max(1_000_000),
  })
  .superRefine((input, context) => {
    if (input.maxOutputTokens > input.priceProfile.outputTokenCeiling)
      context.addIssue({
        code: 'custom',
        path: ['maxOutputTokens'],
        message: 'Output cap exceeds priced allocation',
      });
  });
export const ConfigureUserCollaborationInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: Revision,
  reviewer: CollaborationModelInputSchema,
  rounds: z.number().int().min(1).max(8),
  reason: z.string().trim().min(1).max(2048),
});
export const DisableUserCollaborationInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: Revision,
  reason: z.string().trim().min(1).max(2048),
});
export const GetUserCollaborationStagesInputSchema = z.strictObject({
  taskId: Id,
  planId: Id.optional(),
  afterOrdinal: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  limit: z.number().int().min(1).max(32).default(16),
  generation: Revision.optional(),
});
export const CollaborationPhaseSchema = z.enum(['SOLVE', 'REVIEW', 'REVISE', 'COMPLETE']);
export const CollaborationSlotSchema = z.strictObject({
  modelBinding: RealModelBindingSchema,
  priceProfile: PublicPriceProfileSchema,
  maxOutputTokens: z.number().int().min(1).max(1_000_000),
});
export const CollaborationArtifactRefSchema = z.strictObject({ turnId: Id, artifactHash: Hash });
export const DirectedReviewSchema = z
  .strictObject({
    candidateTurnId: Id,
    candidateArtifactHash: Hash,
    findings: z
      .array(
        z.strictObject({
          id: Id,
          kind: z.enum(['SUPPORT', 'REFUTE', 'REFINE', 'QUESTION']),
          message: z.string().trim().min(1).max(4096),
        }),
      )
      .max(32),
  })
  .superRefine((value, context) => {
    if (new Set(value.findings.map((item) => item.id)).size !== value.findings.length)
      context.addIssue({ code: 'custom', message: 'Duplicate finding ID' });
  });
export const ReviewResponseSchema = z
  .strictObject({
    reviewArtifactHash: Hash,
    responses: z
      .array(
        z.strictObject({
          id: Id,
          disposition: z.enum(['ACCEPT', 'PARTIAL', 'RETAIN', 'DEFER']),
          reason: z.string().trim().min(1).max(4096),
        }),
      )
      .max(32),
  })
  .superRefine((value, context) => {
    if (new Set(value.responses.map((item) => item.id)).size !== value.responses.length)
      context.addIssue({ code: 'custom', message: 'Duplicate review response ID' });
  });
export const CollaborationTurnSchema = z.strictObject({
  planId: Id,
  revision: Revision,
  generation: Revision,
  phase: z.enum(['SOLVE', 'REVIEW', 'REVISE']),
  round: Revision,
  inputVersion: Revision,
  contractVersion: Revision,
  authorizationVersion: Revision,
});
export const CollaborationStateSchema = z.strictObject({
  generation: Revision,
  phase: CollaborationPhaseSchema,
  round: Revision,
  inputVersion: Revision,
  contractVersion: Revision,
  authorizationVersion: Revision,
  candidate: CollaborationArtifactRefSchema.nullable(),
  review: CollaborationArtifactRefSchema.nullable(),
});
export const CollaborationPlanSchema = z
  .strictObject({
    id: Id,
    taskId: Id,
    revision: Revision,
    policyVersion: z.literal('sequential-review-v1'),
    configArtifactHash: Hash,
    createdAt: z.string().datetime(),
    reason: z.string().min(1).max(2048),
    primary: CollaborationSlotSchema,
    reviewer: CollaborationSlotSchema,
    rounds: z.number().int().min(1).max(8),
    state: CollaborationStateSchema,
  })
  .superRefine((plan, context) => {
    const state = plan.state;
    if (
      state.round > plan.rounds ||
      (state.phase === 'SOLVE' &&
        (state.round !== 1 || state.candidate !== null || state.review !== null)) ||
      (state.phase === 'REVIEW' && !state.candidate) ||
      (state.phase === 'REVISE' && (!state.candidate || !state.review)) ||
      (state.phase === 'COMPLETE' &&
        (state.round !== plan.rounds || !state.candidate || !state.review))
    )
      context.addIssue({
        code: 'custom',
        message: 'Collaboration phase has inconsistent round or required source artifacts',
      });
  });
export const CollaborationStageSchema = CollaborationTurnSchema.extend({
  id: Id,
  taskId: Id,
  turnId: Id,
  artifactHash: Hash,
  stageArtifactHash: Hash,
  createdAt: z.string().datetime(),
});
export type CollaborationSlot = z.infer<typeof CollaborationSlotSchema>;
export type CollaborationPlan = z.infer<typeof CollaborationPlanSchema>;
export type CollaborationTurn = z.infer<typeof CollaborationTurnSchema>;
export type CollaborationStage = z.infer<typeof CollaborationStageSchema>;
export type DirectedReview = z.infer<typeof DirectedReviewSchema>;
export interface UserCollaborationView extends CollaborationPlan {
  recentStages: CollaborationStage[];
  requiredBudgetMicroUsd: number;
  protectedTailMicroUsd: number;
}
export interface UserCollaborationStagesPage {
  stages: Array<CollaborationStage & { ordinal: number }>;
  total: number;
  nextAfterOrdinal: number | null;
  hasMore: boolean;
}
