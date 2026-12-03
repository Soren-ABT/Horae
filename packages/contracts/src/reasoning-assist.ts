import { Sha256HexSchema as Hash, RevisionSchema as Revision } from './protocol-primitives.js';
import { z } from 'zod';
import { ModelGetSchema } from './model-execution.js';
import { CheckStatusSchema } from './index.js';
import type { CollaborationSlot } from './collaboration.js';
import { CollaborationModelInputSchema } from './collaboration.js';
import type { TaskView } from './task-view.js';
import type { UserMessageSearchSource } from './message-search.js';
import type { UserRunRecord } from './user-task.js';
import type { RecallKnowledgeInput } from './attachments.js';
import {
  DialoguePurposeSchema,
  DialogueSupplementTextSchema,
  DialogueIntentSchema,
  DiscussionMinimumSchema,
  DiscussionMaximumSchema,
  ReasoningModeSchema,
  ReasoningDiscussionCallLimit,
  DirectedDiscussionTotalLimit,
  ReasoningDiscussionCallsPerRound,
  DialogueVerificationInputSchema,
  type BilateralDialogueMarker,
  type BilateralDialogueState,
  type DialogueIntervention,
} from './reasoning-dialogue.js';

const Id = ModelGetSchema.shape.taskId;
const Text = z.string().trim().min(1).max(8192);
const ReasoningModelSelectionSchema = z.union([
  z.strictObject({ modelEntryId: Id }),
  CollaborationModelInputSchema,
]);
export const ReasoningConsumerSchema = z.strictObject({
  scopeId: Id,
  epoch: Revision,
  premiseVersion: Hash,
});
export type ReasoningConsumer = z.infer<typeof ReasoningConsumerSchema>;
export const ReasoningRequestRejectionSchema = z.strictObject({
  turnId: Id,
  runId: Id,
  ordinal: Revision,
  premiseVersion: Hash,
  policyRevision: z.number().int().nonnegative(),
  reason: z.string().min(1).max(128),
});
export type ReasoningRequestRejection = z.infer<typeof ReasoningRequestRejectionSchema>;
export const RequestReasoningSchema = z.strictObject({
  question: Text,
  reason: Text,
  premiseVersion: Hash,
  modelId: Id.optional(),
  dialogue: z
    .strictObject({
      purpose: DialoguePurposeSchema,
      dependsOnResult: z.boolean().optional(),
      intent: DialogueIntentSchema.optional(),
      alternatives: z.tuple([Text, Text]).optional(),
    })
    .optional(),
});
export const ReasoningTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ROOT') }),
  z.strictObject({ kind: z.literal('MESSAGE'), messageId: Id, artifactHash: Hash }),
  z.strictObject({ kind: z.literal('CANDIDATE'), turnId: Id, artifactHash: Hash }),
]);
export const ReasoningReportInputSchema = z
  .strictObject({
    result: z.enum(['RESOLVED_IN_SCOPE', 'PARTIAL', 'NEEDS_DATA', 'NO_GAIN']),
    claims: z.array(z.strictObject({ id: Id, text: Text })).max(32),
    assumptions: z.array(Text).max(32),
    unresolved: z.array(Text).max(32),
  })
  .refine((v) => new Set(v.claims.map((c) => c.id)).size === v.claims.length, 'Duplicate claim ID');
export const StartUserReasoningInputSchema = z
  .strictObject({
    taskId: Id,
    workUnitId: Id,
    expectedRevision: Revision,
    expectedRunId: Id.nullable(),
    expectedOwnerEpoch: Revision,
    consumer: ReasoningConsumerSchema.optional(),
    modelEntryId: Id.optional(),
    question: Text,
    target: ReasoningTargetSchema.default({ kind: 'ROOT' }),
    maxCalls: z.number().int().min(1).max(DirectedDiscussionTotalLimit).optional(),
    budgetMicroUsd: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    runPolicy: z
      .strictObject({
        maxSteps: z.number().int().min(1).max(200),
        totalSteps: z.number().int().min(1).max(DirectedDiscussionTotalLimit).optional(),
      })
      .optional(),
    execution: z
      .discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('SINGLE'),
          model: CollaborationModelInputSchema.optional(),
        }),
        z.strictObject({
          kind: z.literal('SEQUENTIAL_REVIEW'),
          solver: ReasoningModelSelectionSchema,
          critic: ReasoningModelSelectionSchema,
          synthesis: z.union([
            z.strictObject({ reuse: z.literal('SOLVER') }),
            ReasoningModelSelectionSchema,
          ]),
          rounds: z.number().int().min(1).max(4).default(1),
          reason: z.string().trim().min(1).max(2048),
        }),
        z.strictObject({
          kind: z.literal('BILATERAL_DIALOGUE'),
          purpose: DialoguePurposeSchema.optional(),
          a: ReasoningModelSelectionSchema.optional(),
          b: ReasoningModelSelectionSchema.optional(),
          reason: z.string().trim().min(1).max(2048).optional(),
          dependsOnResult: z.boolean().optional(),
          minDiscussionRounds: DiscussionMinimumSchema.optional(),
          maxDiscussionRounds: DiscussionMaximumSchema.optional(),
          verification: DialogueVerificationInputSchema.extend({
            model: ReasoningModelSelectionSchema.optional(),
          }).optional(),
        }),
      ])
      .optional(),
  })
  .refine(
    (i) =>
      i.execution?.kind !== 'BILATERAL_DIALOGUE' ||
      i.execution.minDiscussionRounds === undefined ||
      i.execution.maxDiscussionRounds === undefined,
    { message: 'Specify one discussion round limit' },
  )
  .refine(
    (input) => (input.maxCalls ?? 0) <= 32 || input.execution?.kind === 'BILATERAL_DIALOGUE',
    {
      path: ['maxCalls'],
      message: 'Only complete discussions may use the full authorized run allowance',
    },
  )
  .refine(
    (input) =>
      input.runPolicy?.totalSteps === undefined ||
      (input.execution?.kind === 'BILATERAL_DIALOGUE' &&
        input.runPolicy.totalSteps >= input.runPolicy.maxSteps),
    {
      path: ['runPolicy', 'totalSteps'],
      message: 'A cumulative grant must cover a complete discussion segment',
    },
  )
  .transform((input) => ({
    ...input,
    maxCalls:
      input.maxCalls ??
      (input.execution?.kind === 'BILATERAL_DIALOGUE'
        ? (input.runPolicy?.totalSteps ?? input.runPolicy?.maxSteps ?? ReasoningDiscussionCallLimit)
        : 4),
  }));
export interface ReasoningExecutionPlan {
  id: string;
  version: 'reasoning-sequential-v1';
  taskId: string;
  workUnitId: string;
  configArtifactHash: string;
  solver: CollaborationSlot;
  critic: CollaborationSlot;
  synthesis: CollaborationSlot;
  rounds: number;
}
export interface ReasoningArtifactRef {
  turnId: string;
  artifactHash: string;
}
export interface ReasoningExecutionState {
  lineageStartOrdinal: number;
  lineageStartPhaseGeneration: number;
  planId: string;
  phase: 'SOLVE' | 'CRITIQUE' | 'SYNTHESIZE' | 'COMPLETE';
  round: number;
  phaseGeneration: number;
  phaseCallsAllocated: number;
  initialCandidateRef: ReasoningArtifactRef | null;
  actorCandidateRef: ReasoningArtifactRef | null;
  critiqueRef: ReasoningArtifactRef | null;
  synthesisRef: ReasoningArtifactRef | null;
}
export interface ReasoningExecutionMarker {
  planId: string;
  configArtifactHash: string;
  phaseGeneration: number;
  phase: 'SOLVE' | 'CRITIQUE' | 'SYNTHESIZE';
  round: number;
  role: 'SOLVER' | 'CRITIC' | 'SYNTHESIS';
  attempt: number;
  slotHash: string;
}
export const GetUserReasoningInputSchema = z.strictObject({ taskId: Id, workUnitId: Id });
export const ListUserReasoningInputSchema = z.strictObject({
  taskId: Id,
  offset: z.number().int().min(0).max(4096).default(0),
  limit: z.number().int().min(1).max(32).default(16),
});
const UnitFence = {
  ...GetUserReasoningInputSchema.shape,
  expectedRevision: Revision,
  expectedEpoch: Revision,
};
export const ReasoningAnswerDeliverySchema = z.enum(['DISCUSSION', 'CONSUMER_UNREVIEWED']);
export type ReasoningAnswerDelivery = z.infer<typeof ReasoningAnswerDeliverySchema>;
export const ControlUserReasoningInputSchema = z
  .strictObject({
    ...UnitFence,
    action: z.enum(['PAUSE', 'RESUME', 'CANCEL', 'ANSWER']),
    message: DialogueSupplementTextSchema.optional(),
    messageId: z.uuid().optional(),
    expectedAnswerDelivery: ReasoningAnswerDeliverySchema.optional(),
  })
  .refine(
    (i) =>
      (i.action === 'ANSWER') === (i.message !== undefined) &&
      (i.action === 'ANSWER' ||
        (i.messageId === undefined && i.expectedAnswerDelivery === undefined)),
    'Exactly ANSWER requires a local message',
  );
export const ReasoningDispositionSchema = z.strictObject({
  workUnitId: Id,
  workUnitEpoch: Revision,
  reportArtifactHash: Hash,
  decision: z.enum(['USE_AS_HYPOTHESIS', 'RETAIN', 'REJECT', 'NEEDS_INPUT']),
  reason: Text,
});
export const DialogueAutoPolicySchema = z
  .strictObject({
    enabled: z.boolean(),
    minDiscussionRounds: DiscussionMinimumSchema.optional(),
    maxDiscussionRounds: DiscussionMaximumSchema.optional(),
    maxCalls: z
      .number()
      .int()
      .min(ReasoningDiscussionCallsPerRound)
      .max(ReasoningDiscussionCallLimit)
      .optional(),
    maxBudgetMicroUsd: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .refine((p) => p.minDiscussionRounds === undefined || p.maxDiscussionRounds === undefined)
  .refine(
    (p) =>
      p.maxDiscussionRounds !== undefined ||
      p.minDiscussionRounds !== undefined ||
      (p.maxCalls ?? 0) <= 32,
  );
export const ConfigureUserReasoningPolicyInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: Revision,
  mode: ReasoningModeSchema,
  reason: Text,
  maxAutoMicroUsd: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  dialogue: DialogueAutoPolicySchema.optional(),
});
export const GetUserReasoningPolicyInputSchema = z.strictObject({ taskId: Id });
export const GetUserReasoningTriggersInputSchema = z.strictObject({
  taskId: Id,
  offset: z.number().int().min(0).max(4096).default(0),
  limit: z.number().int().min(1).max(32).default(16),
});
export interface ReasoningPolicy {
  taskId: string;
  revision: number;
  mode: 'OFF' | 'MANUAL' | 'AUTO';
  artifactHash: string | null;
  bindingHash: string | null;
  maxAutoMicroUsd: number | null;
  dialogue?: z.infer<typeof DialogueAutoPolicySchema>;
  limits: {
    maxEpisodesPerRun: 1;
    maxLocalCalls: 1;
    maxAdditionalModelCalls: 2;
    cooldownRootTurns: 3;
  };
}
export interface UserReasoningPolicyView {
  policy: ReasoningPolicy;
  view: TaskView;
  effect: {
    workUnitId: string;
    sourceRunId: string;
    epochBefore: number;
    operationIds: string[];
  } | null;
}
export interface ReasoningAutoTrigger {
  consumer?: ReasoningConsumer;
  createdSequence: number;
  id: string;
  taskId: string;
  policyRevision: number;
  runId: string;
  evidenceKey: string;
  normalizedProposalHash: string;
  sourceTurnIds: string[];
  sourceArtifactHashes: string[];
  evidenceFingerprint: string;
  rootTurnCount: number;
  status:
    | 'STARTED'
    | 'SKIPPED'
    | 'REJECTED'
    | 'ADVISORY_RETURNED'
    | 'DISPOSITIONED'
    | 'DIALOGUE_NEEDS_INPUT'
    | 'DIALOGUE_CONVERGED'
    | 'DIALOGUE_LIMITED'
    | 'DIALOGUE_DELIVERED'
    | 'CANCELLED'
    | 'FAILED';
  reason: string;
  workUnitId: string | null;
  artifactHash: string;
}
export interface UserReasoningTriggersPage {
  triggers: ReasoningAutoTrigger[];
  total: number;
  nextOffset: number | null;
}
export interface ReasoningAdvisoryFrame {
  consumer?: ReasoningConsumer;
  triggerId: string;
  workUnitId: string;
  workUnitEpoch: number;
  reportArtifactHash: string;
}
export interface ReasoningAutoAdvisory extends ReasoningAdvisoryFrame {
  taskId: string;
  sourceRunId: string;
  candidateTurnId: string;
  candidateArtifactHash: string;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  ownerEpoch: number;
  policyRevision: number;
  budgetMicroUsd: number;
  status: 'PENDING' | 'DISPOSITIONED' | 'CANCELLED' | 'STALE' | 'FAILED';
  assurance: 'UNVERIFIED_ADVISORY';
  checkCoverage: 'NONE';
  responseOperationId: string | null;
  disposition:
    | (z.infer<typeof ReasoningDispositionSchema> & {
        sourceTurnId: string;
        sourceOperationId: string;
        artifactHash: string;
      })
    | null;
  createdSequence: number;
}
export const CheckUserReasoningInputSchema = z.strictObject({
  ...UnitFence,
  candidateTurnId: Id,
  candidateArtifactHash: Hash,
  status: CheckStatusSchema,
  reason: Text,
});
export const HandoffUserReasoningInputSchema = z.strictObject({
  ...UnitFence,
  consumerTaskId: Id,
  consumerScopeId: Id.default('root'),
  reason: Text,
});
export const AdoptUserReasoningInputSchema = z.strictObject({
  taskId: Id,
  handoffId: Id,
  expectedRevision: Revision,
  decision: z.enum(['INCLUDE', 'RETAIN', 'REJECT', 'DEFER']),
  reason: Text,
});
export type StartUserReasoningInput = z.infer<typeof StartUserReasoningInputSchema>;
export type ReasoningReportInput = z.infer<typeof ReasoningReportInputSchema>;
export interface ReasoningFrame {
  consumer?: ReasoningConsumer;
  execution?: ReasoningExecutionMarker;
  dialogue?: BilateralDialogueMarker;
  workUnitId: string;
  epoch: number;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  ownerEpoch: number;
}
export interface ReasoningCheck {
  workUnitEpoch: number;
  id: string;
  candidateTurnId: string;
  candidateArtifactHash: string;
  status: z.infer<typeof CheckStatusSchema>;
  reason: string;
  artifactHash: string;
  source: 'desktop-user';
  assurance: 'human-judgment-not-automated-proof';
}
export interface ReasoningWorkUnit extends Omit<ReasoningFrame, 'dialogue'> {
  dialogue?: BilateralDialogueState;
  /** Published exchanges before a local supplement, for the user-facing transcript only. */
  dialogueInterventions?: DialogueIntervention[];
  /** Root source identity is independent of a manually selected local executor. */
  rootModelBinding?: CollaborationSlot['modelBinding'];
  recallReasoningStages?: Array<{
    stageId: string;
    expectedArtifactHash: string;
    offsetBytes: number;
    maxBytes: number;
  }>;
  executionPlan?: ReasoningExecutionPlan;
  executionState?: ReasoningExecutionState;
  origin?: 'MANUAL' | 'AUTO';
  autoPolicyRevision?: number;
  autoTriggerId?: string;
  assurance?: 'UNVERIFIED_ADVISORY';
  checkCoverage?: 'NONE';
  userMessages?: Array<{
    id: string;
    artifactHash: string;
    text: string;
    submission?: {
      revision: number;
      epoch: number;
      delivery?: ReasoningAnswerDelivery;
      textFormat?: 'ORIGINAL';
    };
  }>;
  recallMessageIds?: string[];
  recallSources?: import('./context-recall.js').RecallSource[];
  recallToolRequestIds?: string[];
  recallKnowledge?: RecallKnowledgeInput;
  recallStages?: Array<{
    stageId: string;
    expectedArtifactHash: string;
    offsetBytes: number;
    maxBytes: number;
  }>;
  history?: { kind: 'messages' | 'tools' | 'stages'; offset: number };
  taskId: string;
  revision: number;
  sourceRunId: string;
  requestHash: string;
  question: string;
  configArtifactHash: string;
  target: z.infer<typeof ReasoningTargetSchema>;
  sourceRevisionHash: string | null;
  slot: CollaborationSlot;
  state: 'QUEUED' | 'ACTIVE' | 'WAITING' | 'PAUSED' | 'RETURNED' | 'CANCELLED' | 'FAILED' | 'STALE';
  waitReason: 'INPUT' | 'CHECK' | 'APPROVAL' | 'DEPENDENCY' | 'BUDGET' | null;
  reason: string | null;
  maxCalls: number;
  callsAllocated: number;
  budgetMicroUsd: number;
  frontier: { summary: string; nextSteps: string[]; unresolved: string[] } | null;
  candidate: { turnId: string; artifactHash: string; reportArtifactHash: string } | null;
  checks: ReasoningCheck[];
  createdSequence: number;
}
export interface ReasoningStage {
  accepted?: boolean;
  execution?: ReasoningExecutionMarker;
  dialogue?: BilateralDialogueMarker;
  id: string;
  taskId: string;
  workUnitId: string;
  epoch: number;
  turnId: string;
  ordinal: number;
  operationId: string;
  artifactHash: string | null;
  kind: string | null;
}
/** Navigation metadata for accepted local proposals; it is never a check or proof. */
export type ReasoningStageHistoryItem = {
  stageId: string;
  turnId: string;
  artifactHash: string;
  epoch: number;
  ordinal: number;
} & (
  | {
      executionKind: 'SINGLE';
      kind: 'progress' | 'needs_input' | 'candidate' | 'recall' | 'tool';
    }
  | {
      executionKind: 'BILATERAL_DIALOGUE';
      dialogue: BilateralDialogueMarker;
    }
  | {
      phase: ReasoningExecutionMarker['phase'];
      round: number;
      role: ReasoningExecutionMarker['role'];
    }
);
export interface ReasoningResultHandoff {
  createdSequence: number;
  candidateTurnId: string;
  id: string;
  taskId: string;
  workUnitId: string;
  producerEpoch: number;
  reportArtifactHash: string;
  candidateArtifactHash: string;
  artifactHash: string;
  consumerTaskId: string;
  consumerScopeId: string;
  consumer?: ReasoningConsumer;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  sourceRevisionHash: string | null;
  freshness: 'CURRENT' | 'STALE';
}
export interface ReasoningConsumerAdoption {
  createdSequence: number;
  id: string;
  taskId: string;
  handoffId: string;
  decision: 'INCLUDE' | 'RETAIN' | 'REJECT' | 'DEFER';
  reason: string;
  artifactHash: string;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  freshness: 'CURRENT' | 'STALE';
}
export interface UserReasoningView {
  /** Exact public root reply that settled this report's use receipt, including historical replies. */
  deliveredAnswer?: Extract<UserMessageSearchSource, { kind: 'MESSAGE' }>;
  autoAdvisory: ReasoningAutoAdvisory | null;
  unit: ReasoningWorkUnit;
  view: TaskView;
  run: UserRunRecord | null;
  stages: ReasoningStage[];
  handoffs: ReasoningResultHandoff[];
  adoptions: ReasoningConsumerAdoption[];
  usage: { spent: number; reserved: number; unknown: number };
  activeOperations: Array<{
    operationId: string;
    runId: string;
    workUnitId: string;
    epoch: number;
    status: string;
  }>;
  allowedActions: {
    adopt: boolean;
    answer: boolean;
    answerDelivery?: ReasoningAnswerDelivery;
    pause: boolean;
    resume: boolean;
    cancel: boolean;
    check: boolean;
    handoff: boolean;
  };
}
export interface UserReasoningList {
  units: ReasoningWorkUnit[];
  total: number;
  nextOffset: number | null;
}

export function reasoningAnswerReceipt(
  unit: ReasoningWorkUnit,
  input: z.infer<typeof ControlUserReasoningInputSchema>,
) {
  if (input.action !== 'ANSWER' || !input.messageId) return 'MISSING';
  const saved = unit.userMessages?.find((entry) => entry.id === input.messageId);
  if (!saved) return 'MISSING';
  const sameText =
    saved.text === input.message ||
    (!saved.submission?.textFormat &&
      !saved.submission?.delivery &&
      !input.expectedAnswerDelivery &&
      saved.text === input.message?.trim());
  return sameText &&
    saved.submission?.revision === input.expectedRevision &&
    saved.submission.epoch === input.expectedEpoch &&
    saved.submission.delivery === input.expectedAnswerDelivery
    ? 'RECEIVED'
    : 'CONFLICT';
}
