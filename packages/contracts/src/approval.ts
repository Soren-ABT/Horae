import { z } from 'zod';
import { IdentifierSchema, RevisionSchema } from './index.js';
import { WorkspaceToolCallSchema } from './workspace.js';
import { ProjectPathSchema } from './project.js';
import { WorkspaceRunToolSchema } from './user-execution.js';
import { ObjectToolCallSchema } from './objects.js';
import { BrowserToolCallSchema } from './browser.js';

const Hash = z.string().regex(/^[a-f0-9]{64}$/),
  Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/**
 * How long an `ask` may wait before it settles as denied.
 *
 * A pending approval used to wait forever, which is why an unattended run could
 * sit for hours on one file write. Ten minutes is long enough for a person to
 * come back, short enough that a run does not appear hung.
 */
export const APPROVAL_WAIT_TIMEOUT_MS = 10 * 60_000;

/** Run reason while only one call waits, as opposed to the whole task stopping. */
export const APPROVAL_WAITING_REASON = 'WAITING_APPROVAL';
/** Legacy reason, still accepted when resuming a record written by an older build. */
export const APPROVAL_REQUIRED_REASON = 'APPROVAL_REQUIRED';

export const ApprovalModeSchema = z.enum(['ASK', 'AUTO']);
export const ApprovalStatusSchema = z.enum(['PENDING', 'APPROVED', 'DENIED', 'STALE', 'RELEASED']);
export const ApprovalEffectSchema = z
  .union([
    WorkspaceToolCallSchema,
    WorkspaceRunToolSchema,
    ObjectToolCallSchema,
    BrowserToolCallSchema,
  ])
  .refine(
    (call) =>
      ['workspace.edit', 'workspace.run', 'objects.transform', 'browser.control'].includes(
        call.name,
      ),
    'Only scoped write, execution or browser effects require approval',
  );
export const ApprovalDescriptorSchema = z.strictObject({
  actionId: IdentifierSchema,
  call: ApprovalEffectSchema,
  runId: IdentifierSchema,
  sourceTurnId: IdentifierSchema,
  sourceOperationId: IdentifierSchema,
  scopeId: IdentifierSchema,
  scopeEpoch: RevisionSchema,
  planId: IdentifierSchema.nullable(),
  planRevision: RevisionSchema.nullable(),
  resourceRevisionHash: Hash,
});
export type ApprovalDescriptor = z.infer<typeof ApprovalDescriptorSchema>;
export const ApprovalPolicySchema = z.strictObject({
  taskId: IdentifierSchema,
  mode: ApprovalModeSchema,
  revision: Count,
  source: z.enum(['legacy-grants', 'explicit-user']),
  updatedAt: z.string().nullable(),
});
export type ApprovalPolicy = z.infer<typeof ApprovalPolicySchema>;
export const ApprovalRequestSchema = z.strictObject({
  id: IdentifierSchema,
  taskId: IdentifierSchema,
  sequence: RevisionSchema,
  status: ApprovalStatusSchema,
  descriptor: ApprovalDescriptorSchema,
  argsHash: Hash,
  bindingHash: Hash,
  inputVersion: RevisionSchema,
  contractVersion: RevisionSchema,
  authorizationVersion: RevisionSchema,
  ownerEpoch: RevisionSchema,
  runOwnerEpoch: RevisionSchema,
  policyRevision: Count,
  policyMode: ApprovalModeSchema,
  createdAt: z.string(),
  reason: z.string().nullable(),
  decision: z
    .discriminatedUnion('source', [
      z.strictObject({
        decision: z.enum(['APPROVE', 'DENY']),
        reason: z.string().max(2048),
        at: z.string(),
        fingerprint: Hash,
        source: z.literal('desktop-user'),
      }),
      z.strictObject({
        decision: z.literal('APPROVE'),
        reason: z.string().max(2048),
        at: z.string(),
        fingerprint: Hash,
        source: z.literal('model-reviewer'),
        reviewId: IdentifierSchema,
      }),
    ])
    .nullable(),
  releasedAt: z.string().nullable(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;
export function userDenialFeedback(request: ApprovalRequest | null): string | undefined {
  const decision = request?.decision;
  return request?.status === 'DENIED' &&
    decision?.source === 'desktop-user' &&
    decision.decision === 'DENY' &&
    decision.reason
    ? decision.reason
    : undefined;
}
export const GetApprovalEditPreviewInputSchema = z.strictObject({
  taskId: IdentifierSchema,
  approvalId: IdentifierSchema,
  path: ProjectPathSchema,
});
export type ApprovalEditPreview =
  { status: 'ready'; before: string; after: string } | { status: 'stale' | 'conflict' | 'limit' };
export const GetUserApprovalsInputSchema = z.strictObject({
  taskId: IdentifierSchema,
  afterSequence: Count.default(0),
  limit: z.number().int().min(1).max(50).default(20),
});
export const ConfigureUserApprovalInputSchema = z.strictObject({
  taskId: IdentifierSchema,
  expectedRevision: RevisionSchema,
  expectedPolicyRevision: Count,
  mode: ApprovalModeSchema,
});
export const DecideUserApprovalInputSchema = z.strictObject({
  taskId: IdentifierSchema,
  approvalId: IdentifierSchema,
  expectedPolicyRevision: Count,
  decision: z.enum(['APPROVE', 'DENY']),
  reason: z.string().trim().max(2048).default(''),
});
export interface UserApprovalView {
  policy: ApprovalPolicy;
  requests: ApprovalRequest[];
  total: number;
  pendingCount: number;
  hasMore: boolean;
  nextAfterSequence: number | null;
  fullAccess: { available: false; reason: 'HOST_BACKEND_UNAVAILABLE' };
}
export interface ApprovalDecisionResult {
  policy: ApprovalPolicy;
  request: ApprovalRequest;
  resume: null | { runId: string; scopeId: string; scopeEpoch: number; planId: string | null };
}
export interface ApprovalGuardResult {
  status: 'ALLOW' | 'PENDING' | 'DENIED' | 'STALE' | 'RELEASED';
  request: ApprovalRequest | null;
  policyRevision: number;
}
