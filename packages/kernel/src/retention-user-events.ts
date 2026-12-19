import { z } from 'zod';
import { retainedCommitDetail } from './retention-commit.js';
import {
  referencedArtifacts,
  retentionResult,
  type UserRetentionResult,
} from './retention-user-common.js';
import { UserTaskHandoffSchema } from '../../contracts/src/user-task.js';
import { ResearchDossierRefSchema, ResearchReadUsageSchema } from '../../contracts/src/research.js';
import { userBranchRecordRetention } from './retention-user-branches.js';
import { ToolHookObservationSchema } from '../../contracts/src/tool-hooks.js';
import { ToolRuleScopeSchema } from '../../contracts/src/tool-rules.js';
import { GoalChangedSchema } from '../../contracts/src/session-goal.js';
import { IdleTicketChangedSchema } from '../../contracts/src/idle-ticket.js';
import { HistoryImportReportSchema } from '../../contracts/src/history-import.js';
import { CompanionChangedSchema } from '../../contracts/src/companion.js';
import { GatewayReceiptSchema } from '../../contracts/src/gateway.js';
import { WorkboardChangedSchema } from '../../contracts/src/workboard.js';
import {
  WorkflowRunChangedSchema,
  WorkflowStepChangedSchema,
} from '../../contracts/src/workflow.js';

const Id = z.string().min(1),
  Count = z.number().int().nonnegative(),
  Hash = z.string().regex(/^[a-f0-9]{64}$/);
const runControl: Readonly<Record<string, z.ZodType>> = {
  ToolHookObserved: ToolHookObservationSchema,
  ToolRuleLayerChanged: z.strictObject({
    scope: ToolRuleScopeSchema,
    ownerId: Id,
    revision: Count,
  }),
  UserRunAuthorized: z.strictObject({ runId: Id, maxSteps: Count }),
  UserRunInterruptRequested: z.strictObject({
    runId: Id.nullable(),
    reason: z.enum(['USER_INTERRUPTED', 'SCHEDULED_TIMEOUT']).optional(),
  }),
  UserRunPauseRequested: z.strictObject({
    runId: Id,
    state: z.enum(['ACTIVE', 'PAUSING', 'PAUSED', 'STOPPED']),
  }),
  UserRunResumed: z.strictObject({ runId: Id }),
  UserRunRecoveryPaused: z.strictObject({ runId: Id }),
  UserRunStopped: z.strictObject({ runId: Id, reason: z.string() }),
  UserMessageAppended: z.strictObject({ messageId: Id, source: z.literal('desktop-user') }),
  UserCollaborationConfigured: z.strictObject({ planId: Id, configArtifactHash: Hash }),
  UserCollaborationDisabled: z.strictObject({ planId: Id, reason: z.string() }),
  UserStrategyMigrated: UserTaskHandoffSchema,
  CandidateSelected: z.strictObject({
    id: Id,
    taskId: Id,
    candidateId: Id,
    artifactHash: Hash,
    reason: z.string(),
    previousRevision: Count,
  }),
  HumanReviewRecorded: z.strictObject({
    receiptId: Id,
    decision: z.enum(['APPROVE', 'REJECT']),
    adjudicator: z.literal('human-review-v1'),
    assurance: z.string(),
    researchVerificationUsage: ResearchReadUsageSchema.optional(),
    researchCheckId: Id.optional(),
    researchDossier: ResearchDossierRefSchema.optional(),
  }),
  UserInputInterruptRequested: z.strictObject({ submissionId: Id }),
  UserInboxQueueChanged: z.strictObject({ order: z.array(Id).max(32) }),
  UserRunYieldedToInbox: z.strictObject({
    runId: Id,
    submissionId: Id,
    dispatchedEffectsPreserved: z.literal(true),
  }),
  UserToolApprovalRequired: z.strictObject({ requestId: Id, approvalId: Id, runId: Id }),
};
const direct: Readonly<Record<string, z.ZodType>> = {
  SessionGoalChanged: GoalChangedSchema,
  IdleTicketChanged: IdleTicketChangedSchema,
  CompanionChanged: CompanionChangedSchema,
  GatewayChanged: GatewayReceiptSchema.pick({
    id: true,
    routeId: true,
    revision: true,
    state: true,
  }),
  ExternalHistoryImported: HistoryImportReportSchema.pick({
    sourceFormat: true,
    originalHash: true,
    importedMessages: true,
    state: true,
  }),
  WorkboardChanged: WorkboardChangedSchema,
  WorkflowRunChanged: WorkflowRunChangedSchema,
  WorkflowStepChanged: WorkflowStepChangedSchema,
  UserTranscriptImported: z.strictObject({ sourceSessionId: Id, sha256: Hash }),
  UserSessionBundleImported: z.strictObject({ sourceSessionId: Id, manifestHash: Hash }),
  UserSubmissionRejected: z.strictObject({ submissionId: Id, reason: z.string() }),
  UserSubmissionQueued: z.strictObject({
    submissionId: Id,
    sequence: Count,
    intent: z.enum(['SAVE', 'ADVANCE', 'QUEUE', 'INTERRUPT']),
  }),
  UserSubmissionApplied: z.strictObject({
    submissionId: Id,
    authorizationVersion: Count.optional(),
    materialsHash: Hash.optional(),
    inputVersion: Count,
    ownerEpoch: Count,
    messageId: Id,
    runId: Id.nullable(),
    appliedAfterTurnId: Id.nullable(),
  }),
  TurnDegraded: z.strictObject({
    turnId: Id,
    operationId: Id,
    level: z.literal('unparsed-prose'),
    parseLevel: z.string(),
    messageId: Id,
    characters: Count,
  }),
  RepeatedProposalReminder: z.strictObject({
    turnId: Id,
    operationId: Id,
    repeats: Count,
    kind: z.string(),
  }),
  RuntimeObjectRecorded: z.strictObject({
    id: Id,
    version: Hash,
    sourceId: Id,
    scopeId: Id.nullable(),
  }),
  RuntimeSwitchActionDeferred: z.strictObject({ operationId: Id, artifactHash: Hash.optional() }),
  RuntimeSwitchCancelled: z.strictObject({ switchId: Id, reason: z.string() }),
  RuntimeSwitchCommitted: z.strictObject({
    switchId: Id,
    generation: Count,
    handoffHash: Hash,
    target: z.enum(['SINGLE', 'ULTRA']),
  }),
  RuntimeSwitchRequested: z.strictObject({ switchId: Id, target: z.enum(['SINGLE', 'ULTRA']) }),
  UnreleasedActionYielded: z.strictObject({ operationId: Id, reason: z.string() }),
};
export function userAuthorityEventRetention(
  type: string,
  raw: unknown,
): UserRetentionResult | undefined {
  const schema = runControl[type];
  if (schema) {
    // Tool-rule edits are also emitted directly by the rule store, without a task commit envelope.
    if (type === 'ToolRuleLayerChanged' && schema.safeParse(raw).success)
      return retentionResult([]);
    const value = retainedCommitDetail(raw, schema);
    return retentionResult(
      referencedArtifacts(value, [
        ['configArtifactHash', 'collaboration-config'],
        ['manifestHashes.*', 'attachment-manifest'],
        ['generationHash', 'knowledge-generation'],
        ['researchDossier.artifactHash', 'research-dossier'],
        ['artifactHash', type === 'UserStrategyMigrated' ? 'user-handoff' : 'model-output'],
      ]),
    );
  }
  if (direct[type]) {
    const value = direct[type]!.parse(raw);
    return retentionResult(
      type === 'ExternalHistoryImported'
        ? referencedArtifacts(value, [['originalHash', 'opaque']])
        : type === 'WorkflowRunChanged'
          ? referencedArtifacts(value, [['resultHash', 'opaque']])
          : type === 'WorkflowStepChanged'
            ? referencedArtifacts(value, [['outputHash', 'opaque']])
            : type === 'RuntimeObjectRecorded'
              ? referencedArtifacts(value, [['version', 'opaque']])
              : type === 'RuntimeSwitchActionDeferred'
                ? referencedArtifacts(value, [['artifactHash', 'model-output']])
                : type === 'RuntimeSwitchCommitted'
                  ? referencedArtifacts(value, [['handoffHash', 'runtime-handoff']])
                  : [],
    );
  }
  if (type === 'UserTaskForked') return userBranchRecordRetention('task-fork', 'event', raw);
  return undefined;
}
