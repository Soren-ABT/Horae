import { z } from 'zod';
import {
  ReasoningConsumerSchema,
  ReasoningAnswerDeliverySchema,
  ReasoningTargetSchema,
  ReasoningDispositionSchema,
  DialogueAutoPolicySchema,
} from '../../contracts/src/reasoning-assist.js';
import { CollaborationSlotSchema } from '../../contracts/src/collaboration.js';
import {
  BilateralDialogueMarkerSchema,
  BilateralDialogueStateSchema,
  DialogueInterventionSchema,
  DirectedDialogueVersions,
  DiscussionMinimumSchema,
  DiscussionMaximumSchema,
  DialoguePurposeSchema,
  DialogueVerificationStateSchema,
} from '../../contracts/src/reasoning-dialogue.js';
import { RealModelBindingSchema } from '../../contracts/src/model-execution.js';
import { CheckStatusSchema, FrontierSchema } from '../../contracts/src/index.js';
import { WorkProposalSchema } from '../../contracts/src/user-task.js';
import { Hash, Id, Text, Count, NullableHash } from './retention-execution-types.js';

export const ArtifactRef = z.strictObject({ turnId: Id, artifactHash: Hash });
export const ExecutionPlanBody = z.strictObject({
  id: Id,
  version: z.literal('reasoning-sequential-v1'),
  taskId: Id,
  workUnitId: Id,
  solver: CollaborationSlotSchema,
  critic: CollaborationSlotSchema,
  synthesis: CollaborationSlotSchema,
  rounds: Count,
  reason: Text,
});
export const ExecutionPlan = ExecutionPlanBody.extend({ configArtifactHash: Hash });
export const ExecutionMarker = z.strictObject({
  planId: Id,
  configArtifactHash: Hash,
  phaseGeneration: Count,
  phase: z.enum(['SOLVE', 'CRITIQUE', 'SYNTHESIZE']),
  round: Count,
  role: z.enum(['SOLVER', 'CRITIC', 'SYNTHESIS']),
  attempt: Count,
  slotHash: Hash,
});
export const ExecutionState = z.strictObject({
  lineageStartOrdinal: Count,
  lineageStartPhaseGeneration: Count,
  planId: Id,
  phase: z.enum(['SOLVE', 'CRITIQUE', 'SYNTHESIZE', 'COMPLETE']),
  round: Count,
  phaseGeneration: Count,
  phaseCallsAllocated: Count,
  initialCandidateRef: ArtifactRef.nullable(),
  actorCandidateRef: ArtifactRef.nullable(),
  critiqueRef: ArtifactRef.nullable(),
  synthesisRef: ArtifactRef.nullable(),
});
export const CheckBody = z.strictObject({
  workUnitEpoch: Count,
  id: Id,
  candidateTurnId: Id,
  candidateArtifactHash: Hash,
  status: CheckStatusSchema,
  reason: Text,
  source: z.literal('desktop-user'),
  assurance: z.literal('human-judgment-not-automated-proof'),
});
export const Check = CheckBody.extend({ artifactHash: Hash });
export const UserMessage = z.strictObject({
  id: Id,
  artifactHash: Hash,
  text: Text,
  submission: z
    .strictObject({
      revision: Count,
      epoch: Count,
      delivery: ReasoningAnswerDeliverySchema.optional(),
      textFormat: z.literal('ORIGINAL').optional(),
    })
    .optional(),
});
const StageRecall = z.strictObject({
  stageId: Id,
  expectedArtifactHash: Hash,
  offsetBytes: Count,
  maxBytes: Count,
});
export const WorkUnit = z.strictObject({
  singlePass: z.literal(true).optional(),
  rootModelBinding: RealModelBindingSchema.optional(),
  recallReasoningStages: z.array(StageRecall).optional(),
  executionPlan: ExecutionPlan.optional(),
  executionState: ExecutionState.optional(),
  dialogue: BilateralDialogueStateSchema.optional(),
  dialogueInterventions: z.array(DialogueInterventionSchema).max(16).optional(),
  origin: z.enum(['MANUAL', 'AUTO']).optional(),
  autoPolicyRevision: Count.optional(),
  autoTriggerId: Id.optional(),
  assurance: z.literal('UNVERIFIED_ADVISORY').optional(),
  checkCoverage: z.literal('NONE').optional(),
  userMessages: z.array(UserMessage).optional(),
  recallMessageIds: z.array(Id).optional(),
  recallSources: WorkProposalSchema.shape.recallSources,
  recallToolRequestIds: z.array(Id).optional(),
  recallKnowledge: WorkProposalSchema.shape.recallKnowledge,
  recallStages: WorkProposalSchema.shape.recallStages,
  history: WorkProposalSchema.shape.history,
  consumer: ReasoningConsumerSchema.optional(),
  execution: ExecutionMarker.optional(),
  workUnitId: Id,
  epoch: Count,
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
  ownerEpoch: Count,
  taskId: Id,
  revision: Count,
  sourceRunId: Id,
  requestHash: Hash,
  question: Text,
  configArtifactHash: Hash,
  target: ReasoningTargetSchema,
  sourceRevisionHash: NullableHash,
  slot: CollaborationSlotSchema,
  state: z.enum([
    'QUEUED',
    'ACTIVE',
    'WAITING',
    'PAUSED',
    'RETURNED',
    'CANCELLED',
    'FAILED',
    'STALE',
  ]),
  waitReason: z.enum(['INPUT', 'CHECK', 'APPROVAL', 'DEPENDENCY', 'BUDGET']).nullable(),
  reason: Text.nullable(),
  maxCalls: Count,
  callsAllocated: Count,
  budgetMicroUsd: Count,
  frontier: FrontierSchema.nullable(),
  candidate: ArtifactRef.extend({ reportArtifactHash: Hash }).nullable(),
  checks: z.array(Check),
  createdSequence: Count,
});
export const Config = z.strictObject({
  singlePass: z.literal(true).optional(),
  version: z.literal(1),
  consumer: ReasoningConsumerSchema.optional(),
  taskId: Id,
  workUnitId: Id,
  question: Text,
  target: ReasoningTargetSchema,
  targetContent: Text.nullable(),
  root: z.unknown(),
  slot: CollaborationSlotSchema.optional(),
  dialoguePurpose: DialoguePurposeSchema.optional(),
  dialogueVersion: DirectedDialogueVersions.optional(),
  dialogueMinimumRounds: DiscussionMinimumSchema.optional(),
  dialogueMaximumRounds: DiscussionMaximumSchema.optional(),
  dialoguePromptVersion: z.string().min(1).optional(),
  dialogueSlots: z
    .strictObject({ A: CollaborationSlotSchema, B: CollaborationSlotSchema })
    .optional(),
  dialogueVerification: DialogueVerificationStateSchema.optional(),
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
});
export const Stage = z.strictObject({
  accepted: z.boolean().optional(),
  execution: ExecutionMarker.optional(),
  dialogue: BilateralDialogueMarkerSchema.optional(),
  id: Id,
  taskId: Id,
  workUnitId: Id,
  epoch: Count,
  turnId: Id,
  ordinal: Count,
  operationId: Id,
  artifactHash: NullableHash,
  kind: Text.nullable(),
});
export const HandoffBody = z.strictObject({
  createdSequence: Count,
  candidateTurnId: Id,
  id: Id,
  taskId: Id,
  workUnitId: Id,
  producerEpoch: Count,
  reportArtifactHash: Hash,
  candidateArtifactHash: Hash,
  consumerTaskId: Id,
  consumerScopeId: Id,
  consumer: ReasoningConsumerSchema.optional(),
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
  sourceRevisionHash: NullableHash,
  freshness: z.enum(['CURRENT', 'STALE']),
  reason: Text,
  checks: z.array(Check),
});
export const Handoff = HandoffBody.extend({ artifactHash: Hash });
export const AdoptionBody = z.strictObject({
  createdSequence: Count,
  id: Id,
  taskId: Id,
  handoffId: Id,
  decision: z.enum(['INCLUDE', 'RETAIN', 'REJECT', 'DEFER']),
  reason: Text,
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
  freshness: z.enum(['CURRENT', 'STALE']),
});
export const Adoption = AdoptionBody.extend({ artifactHash: Hash });
export const DispositionBody = ReasoningDispositionSchema.extend({
  sourceTurnId: Id,
  sourceOperationId: Id,
});
export const Disposition = DispositionBody.extend({ artifactHash: Hash });
export const PolicyBody = z.strictObject({
  taskId: Id,
  revision: Count,
  mode: z.enum(['OFF', 'MANUAL', 'AUTO']),
  bindingHash: NullableHash,
  maxAutoMicroUsd: Count.nullable(),
  dialogue: DialogueAutoPolicySchema.optional(),
  limits: z.strictObject({
    maxEpisodesPerRun: z.literal(1),
    maxLocalCalls: z.literal(1),
    maxAdditionalModelCalls: z.literal(2),
    cooldownRootTurns: z.literal(3),
  }),
  reason: Text.optional(),
});
export const Policy = PolicyBody.extend({ artifactHash: NullableHash });
export const TriggerBody = z.strictObject({
  consumer: ReasoningConsumerSchema.optional(),
  id: Id,
  taskId: Id,
  policyRevision: Count,
  runId: Id,
  evidenceKey: Hash,
  normalizedProposalHash: Hash,
  sourceTurnIds: z.array(Id),
  sourceArtifactHashes: z.array(Hash),
  evidenceFingerprint: Hash,
  rootTurnCount: Count,
  status: z.enum([
    'STARTED',
    'SKIPPED',
    'REJECTED',
    'ADVISORY_RETURNED',
    'DISPOSITIONED',
    'DIALOGUE_NEEDS_INPUT',
    'DIALOGUE_CONVERGED',
    'DIALOGUE_LIMITED',
    'DIALOGUE_DELIVERED',
    'CANCELLED',
    'FAILED',
  ]),
  reason: Text,
  workUnitId: Id.nullable(),
});
export const Trigger = TriggerBody.extend({ createdSequence: Count, artifactHash: Hash });
export const TriggerArtifact = z.union([
  TriggerBody.extend({ version: z.literal(1), kind: z.literal('root-progress-repeat-evidence') }),
  TriggerBody.extend({
    version: z.literal(2),
    kind: z.literal('scoped-reasoning-request'),
    consumer: ReasoningConsumerSchema,
  }),
]);
export const Advisory = z.strictObject({
  consumer: ReasoningConsumerSchema.optional(),
  triggerId: Id,
  workUnitId: Id,
  workUnitEpoch: Count,
  reportArtifactHash: Hash,
  taskId: Id,
  sourceRunId: Id,
  candidateTurnId: Id,
  candidateArtifactHash: Hash,
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
  ownerEpoch: Count,
  policyRevision: Count,
  budgetMicroUsd: Count,
  status: z.enum(['PENDING', 'DISPOSITIONED', 'CANCELLED', 'STALE', 'FAILED']),
  assurance: z.literal('UNVERIFIED_ADVISORY'),
  checkCoverage: z.literal('NONE'),
  responseOperationId: Id.nullable(),
  disposition: Disposition.nullable(),
  createdSequence: Count,
});
