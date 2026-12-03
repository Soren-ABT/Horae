import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
import { IdentifierSchema } from './index.js';
import { DecideUserApprovalInputSchema } from './approval.js';
import { ProjectPathSchema } from './project.js';

const Count = DecideUserApprovalInputSchema.shape.expectedPolicyRevision;
export const ApprovalReviewerOptionsSchema = z.strictObject({
  modelEntryId: IdentifierSchema.nullable(),
  maxReviews: z.number().int().min(1).max(20).default(5),
  autoApproveNewFiles: z.array(ProjectPathSchema).max(16).default([]),
});
export const ConfigureApprovalReviewerSchema = ApprovalReviewerOptionsSchema.extend({
  expectedRevision: Count,
});
export const ApprovalReviewerPolicySchema = ApprovalReviewerOptionsSchema.extend({
  taskId: IdentifierSchema,
  revision: Count,
});
export type ConfigureApprovalReviewer = z.input<typeof ConfigureApprovalReviewerSchema>;
export type ApprovalReviewerPolicy = z.infer<typeof ApprovalReviewerPolicySchema>;

export const ApprovalReviewRefSchema = z.strictObject({
  taskId: IdentifierSchema,
  approvalId: IdentifierSchema,
});
export const RequestApprovalReviewSchema = z.strictObject({
  policyRevision: DecideUserApprovalInputSchema.shape.expectedPolicyRevision,
  modelEntryId: IdentifierSchema,
});
export const StartApprovalReviewSchema = ApprovalReviewRefSchema.extend(
  RequestApprovalReviewSchema.shape,
);
export const ApprovalReviewFindingSchema = z.strictObject({
  recommendation: z.enum(['LOW_RISK', 'REJECT', 'NEEDS_USER']),
  evidence: z.string().trim().min(1).max(1200),
});
export const ApprovalReviewSchema = z.strictObject({
  kind: z.literal('approval-review'),
  id: IdentifierSchema,
  taskId: IdentifierSchema,
  approvalId: IdentifierSchema,
  bindingHash: Hash,
  policyRevision: Count,
  runId: IdentifierSchema.nullable(),
  modelEntryId: IdentifierSchema,
  automatic: z
    .strictObject({
      revision: Count,
      permissionRevision: Count,
      rules: Hash,
      preauthorizedCreate: z.boolean().default(false),
    })
    .nullable(),
  state: z.enum(['RUNNING', 'REVIEWED', 'NEEDS_USER']),
  finding: ApprovalReviewFindingSchema.nullable(),
  fallback: z
    .enum(['APPROVAL_CLOSED', 'MODEL_UNAVAILABLE', 'MODEL_FAILED', 'INVALID_RESULT'])
    .nullable(),
  createdAt: z.string(),
  settledAt: z.string().nullable(),
});
export type ApprovalReview = z.infer<typeof ApprovalReviewSchema>;
export type RequestApprovalReview = z.input<typeof RequestApprovalReviewSchema>;
