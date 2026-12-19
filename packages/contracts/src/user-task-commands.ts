import { z } from 'zod';
import { DomainModeSchema } from './modes.js';
import { AttachmentSelectionsSchema, type AttachmentSelection } from './attachments.js';
import { WorkspaceFileInputSchema } from './workspace.js';
import { CreateModelTaskInputSchema, PublicPriceProfileSchema } from './model-task-plan.js';
import { RealModelBindingSchema } from './model-execution.js';
import type { TaskView } from './task-view.js';
import { type ProjectSnapshotSummary, type ProjectEntry } from './project.js';
import { Id, Revision, Hash, NamedTexts } from './user-task-shared.js';

export const CreateUserTaskInputSchema = CreateModelTaskInputSchema.safeExtend({
  mode: DomainModeSchema,
  goal: z.string().trim().min(1).max(32768),
  hardConstraints: NamedTexts.default([]),
  acceptanceCriteria: NamedTexts.optional(),
  projectSnapshotId: Id.optional(),
});

export type CreateUserTaskInput = z.infer<typeof CreateUserTaskInputSchema>;

const Ref = { taskId: Id, expectedRevision: Revision };

export const MigrateUserTaskInputSchema = z
  .strictObject({
    ...Ref,
    mode: DomainModeSchema,
    connectionId: Id,
    connectionRevision: Revision,
    priceProfile: PublicPriceProfileSchema,
    maxOutputTokens: z.number().int().min(1).max(1_000_000),
    reason: z.string().trim().min(1).max(2048),
  })
  .superRefine((input, context) => {
    if (input.maxOutputTokens > input.priceProfile.outputTokenCeiling)
      context.addIssue({
        code: 'custom',
        path: ['maxOutputTokens'],
        message: 'Output cap exceeds the declared pricing allocation',
      });
  });

export type MigrateUserTaskInput = z.infer<typeof MigrateUserTaskInputSchema>;

const HandoffStrategySchema = z.strictObject({
  mode: z.enum(['coding', 'research', 'reasoning', 'general']),
  modelBinding: RealModelBindingSchema,
});

export const UserTaskHandoffSchema = z.strictObject({
  id: Id,
  taskId: Id,
  artifactHash: Hash,
  createdAt: z.string().datetime(),
  reason: z.string().min(1).max(2048),
  from: HandoffStrategySchema,
  to: HandoffStrategySchema,
  inputVersion: Revision,
  contractVersion: Revision,
  authorizationVersion: Revision,
  sourceRevision: Revision,
  committedRevision: Revision,
  ownerEpoch: Revision,
});

export type UserTaskHandoff = z.infer<typeof UserTaskHandoffSchema>;

export const UserRunMaxStepsSchema = z.number().int().min(1).max(200);

export const StartUserTaskInputSchema = z.strictObject({
  ...Ref,
  maxSteps: UserRunMaxStepsSchema.default(1),
});

export const AppendUserMessageInputSchema = z.strictObject({
  ...Ref,
  message: z.string().trim().min(1).max(32768),
});

export const SubmitUserMessageInputSchema = z
  .strictObject({
    submissionId: Id,
    taskId: Id,
    message: z.string().trim().max(32768),
    attachments: AttachmentSelectionsSchema.optional(),
    intent: z.enum(['SAVE', 'ADVANCE', 'QUEUE', 'INTERRUPT']),
    expectedQueue: z.array(Id).max(32).optional(),
    expectedInputVersion: Revision,
    expectedContractVersion: Revision,
    expectedAuthorizationVersion: Revision,
    expectedOwnerEpoch: Revision,
    expectedRunId: Id.nullable(),
    runPolicy: z.strictObject({ maxSteps: UserRunMaxStepsSchema }).optional(),
    enableProjectEdits: z.literal(true).optional(),
  })
  .superRefine((input, context) => {
    if (input.expectedQueue && input.intent !== 'INTERRUPT')
      context.addIssue({
        code: 'custom',
        message: 'Only interrupts may supersede the confirmed queue',
      });
    if (!input.message && !input.attachments?.length)
      context.addIssue({
        code: 'custom',
        message: 'A message needs text or a ready attachment selection',
      });
    if (
      (input.intent === 'SAVE' && input.runPolicy) ||
      (input.intent === 'ADVANCE' && !input.runPolicy)
    )
      context.addIssue({
        code: 'custom',
        message: 'SAVE cannot authorize execution; ADVANCE requires a bounded runPolicy',
      });
    if (new TextEncoder().encode(input.message).byteLength > 65536)
      context.addIssue({ code: 'custom', message: 'Submitted message exceeds 64 KiB UTF-8' });
  });

export type SubmitUserMessageInput = z.infer<typeof SubmitUserMessageInputSchema>;

export const StopUserTaskInputSchema = z.strictObject({
  taskId: Id,
  expectedRunId: Id.nullable(),
  expectedOwnerEpoch: Revision,
  expectedRevision: Revision.optional(),
  action: z.enum(['PAUSE', 'CANCEL', 'INTERRUPT']),
});

export const GetUserInboxInputSchema = z.strictObject({
  taskId: Id,
  afterSequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  limit: z.number().int().min(1).max(50).default(20),
});

export const ProcessUserInboxInputSchema = z.strictObject({
  taskId: Id,
  expectedRunId: Id.nullable().optional(),
});

export const YieldUserInboxInputSchema = z.strictObject({ taskId: Id, expectedRunId: Id });

export const ApplyUserInboxInputSchema = z.strictObject({
  taskId: Id,
  expectedSubmissionId: Id,
  expectedRunId: Id.nullable(),
  expectedOwnerEpoch: Revision,
});

export const EditUserInboxQueueInputSchema = z.strictObject({
  taskId: Id,
  expectedOrder: z.array(Id).min(1).max(32),
  action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('REORDER'), order: z.array(Id).min(2).max(32) }),
    z.strictObject({ kind: z.literal('REMOVE'), submissionId: Id }),
    z.strictObject({
      kind: z.literal('REPLACE'),
      submissionId: Id,
      replacementId: Id,
      message: SubmitUserMessageInputSchema.shape.message,
    }),
  ]),
});
export type EditUserInboxQueueInput = z.infer<typeof EditUserInboxQueueInputSchema>;

export const GetUserSubmissionInputSchema = z.strictObject({
  taskId: Id,
  submissionId: Id,
  includeQueuedText: z.literal(true).optional(),
});

export interface UserSubmissionReceipt {
  attachments?: AttachmentSelection[];
  submissionId: string;
  taskId: string;
  sequence: number;
  predecessorId: string | null;
  enqueuedAt: string;
  intent: SubmitUserMessageInput['intent'];
  status: 'RECEIVED' | 'QUEUED' | 'APPLIED' | 'REJECTED';
  reason: string | null;
  messageArtifactHash: string;
  runPolicy: { maxSteps: number } | null;
  messageExcerpt: string;
  messageTruncated: boolean;
  admitted: {
    inputVersion: number;
    contractVersion: number;
    authorizationVersion: number;
    ownerEpoch: number;
    runId: string | null;
  };
  applied: {
    authorizationVersion?: number;
    materialsHash?: string;
    inputVersion: number;
    ownerEpoch: number;
    messageId: string;
    runId: string | null;
    appliedAfterTurnId: string | null;
  } | null;
}

export interface UserSubmissionResult {
  receipt: UserSubmissionReceipt;
  view: TaskView;
  /** Only included on explicit reads of a pending, editable queue item. */
  queuedText?: string;
}

export interface UserInboxYieldResult {
  yielded: boolean;
  view: TaskView;
}

export interface PendingUserMessage extends Pick<
  UserSubmissionReceipt,
  'submissionId' | 'sequence' | 'messageExcerpt' | 'messageTruncated'
> {
  attachmentCount?: number;
  reorderable?: false;
}

export interface UserInboxQueueView {
  revision: number;
  pending: PendingUserMessage[];
}

export interface UserInboxPage extends Partial<UserInboxQueueView> {
  items: UserSubmissionReceipt[];
  total: number;
  /** Dispatch order, including messages outside the history page. */
  pending?: PendingUserMessage[];
  nextAfterSequence: number | null;
  hasMore: boolean;
}

export const PauseUserTaskInputSchema = z.strictObject(Ref);

export const ResumeUserTaskInputSchema = z.strictObject({ ...Ref, runId: Id });

export const UserNextTurnInputSchema = z.strictObject({
  id: Id,
  taskId: Id,
  ownerEpoch: Revision,
  runId: Id,
  allowBilateralParallel: z.boolean().optional(),
});

export const BindUserProjectInputSchema = z.strictObject({ ...Ref, snapshotId: Id });

export const RevokeUserProjectInputSchema = z.strictObject({
  ...Ref,
  expectedAuthorizationVersion: Revision,
});

export const EnableUserWorkspaceInputSchema = z.strictObject({ ...Ref });

export const RevokeUserWorkspaceInputSchema = z.strictObject({
  ...Ref,
  workspaceId: Id,
  expectedAuthorizationVersion: Revision,
});

export const ReviewUserWorkspaceInputSchema = z.strictObject({
  ...Ref,
  workspaceId: Id,
  revisionHash: Hash,
  decision: z.enum(['APPROVE', 'REJECT']),
});

export const AddUserWorkspaceRootInputSchema = z.strictObject({
  ...Ref,
  path: z.string().min(1).max(4096),
});

export const GetUserWorkspaceInputSchema = z.strictObject({
  taskId: Id,
  afterPath: z.string().max(1024).optional(),
  limit: z.number().int().min(1).max(50).default(50),
});

export const GetUserWorkspaceFileInputSchema = WorkspaceFileInputSchema.extend({
  taskId: Id,
  revisionHash: Hash,
});

export interface UserWorkspaceReview {
  id: string;
  taskId: string;
  workspaceId: string;
  revisionHash: string;
  decision: 'APPROVE' | 'REJECT';
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  createdAt: string;
  assurance: 'human-review-not-executed';
}

export interface UserWorkspace {
  id: string;
  taskId: string;
  baseSnapshotId: string;
  baseManifestHash: string;
  /** Real project directory this working copy edits; absent on legacy copies. */
  rootPath?: string;
  /** Additional directories addressed as `<alias>/<relative path>`. */
  roots?: Array<{ alias: string; path: string }>;
  revisionHash: string;
  initialRevisionHash: string;
  sequence: number;
  state: 'ACTIVE' | 'REVOKED';
  authorizationVersion: number;
  writtenBytesUsed: number;
  /** Verified bytes already present before successful appends. */
  reusedPrefixBytes?: number;
  writtenBytesReserved: number;
  review: UserWorkspaceReview | null;
}

/** A review authorizes the exact working copy under the task versions the user inspected. */
export function requiresWorkspaceReview(
  task: Pick<TaskView['task'], 'inputVersion' | 'contractVersion' | 'authorizationVersion'>,
  workspace: UserWorkspace | null,
): boolean {
  if (!workspace || workspace.revisionHash === workspace.initialRevisionHash) return false;
  const review = workspace.review;
  return (
    review?.decision !== 'APPROVE' ||
    review.revisionHash !== workspace.revisionHash ||
    review.inputVersion !== task.inputVersion ||
    review.contractVersion !== task.contractVersion ||
    review.authorizationVersion !== task.authorizationVersion
  );
}

export interface UserWorkspacePage {
  workspace: UserWorkspace | null;
  changes: Array<{ path: string; beforeHash: string | null; afterHash: string | null }>;
  totalChanges: number;
  hasMore: boolean;
  nextAfterPath: string | null;
}

export const GetProjectSnapshotInputSchema = z.strictObject({
  snapshotId: Id,
  afterPath: z.string().max(1024).optional(),
  limit: z.number().int().min(1).max(50).default(50),
});

export interface ProjectSnapshotPage {
  summary: ProjectSnapshotSummary;
  entries: ProjectEntry[];
  exclusions: Array<{ path?: string | undefined; reason: string; count: number }>;
  nextAfterPath: string | null;
  hasMore: boolean;
}

export interface UserProjectGrant {
  taskId: string;
  snapshotId: string;
  manifestHash: string;
  authorizationVersion: number;
  state: 'ACTIVE' | 'REVOKED';
  policyVersion: 'project-readonly-v1';
}
