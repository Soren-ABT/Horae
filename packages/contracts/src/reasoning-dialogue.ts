import { z } from 'zod';
import { DialogueCheckWitnessSchema, DialogueNumberSchema } from './reasoning-witness.js';
import { CollaborationSlotSchema } from './collaboration.js';
import { Id, Hash, Text, USER_TASK_LIMITS } from './user-task-shared.js';

export const ReasoningDialogueVersion = 'reasoning-dialogue-v1';
export const DirectedDialogueVersions = z.enum([
  'reasoning-dialogue-v2',
  'reasoning-dialogue-v3',
  'reasoning-dialogue-v4',
]);
export const DirectedDialogueVersion = DirectedDialogueVersions.enum['reasoning-dialogue-v4'];
export function usesDialogueEvidence(version: string) {
  return version === 'reasoning-dialogue-v3' || version === DirectedDialogueVersion;
}
const ProtocolVersion = z.enum([ReasoningDialogueVersion, ...DirectedDialogueVersions.options]);
export const ReasoningDialogueMinimumCalls = 6;
export const ReasoningDialogueDefaultCalls = 8;
export const ReasoningDiscussionCallsPerRound = 4;
export const ReasoningDiscussionCallLimit = 200;
export const DirectedDiscussionTotalLimit = USER_TASK_LIMITS.turns;
export const ReasoningDiscussionDefaultRounds = 6;
export const DiscussionCapacity = ReasoningDiscussionCallLimit / ReasoningDiscussionCallsPerRound;
export const DiscussionMaximumSchema = z.number().int().min(1).max(DiscussionCapacity);
// Historical requests and frozen discussions used a minimum of four or more rounds.
export const DiscussionMinimumSchema = DiscussionMaximumSchema.min(4);
export function configuredDiscussionLimit(settings?: {
  maxDiscussionRounds?: number | undefined;
  minDiscussionRounds?: number | undefined;
}) {
  return (
    settings?.maxDiscussionRounds ??
    settings?.minDiscussionRounds ??
    ReasoningDiscussionDefaultRounds
  );
}
export const ReasoningModeSchema = z.enum(['OFF', 'MANUAL', 'AUTO']);
export const ReasoningDefaultsSchema = z.union([
  z.strictObject({ mode: ReasoningModeSchema, maxDiscussionRounds: DiscussionMaximumSchema }),
  z
    .strictObject({ mode: ReasoningModeSchema, minDiscussionRounds: DiscussionMinimumSchema })
    .transform(({ mode, minDiscussionRounds }) => ({
      mode,
      maxDiscussionRounds: minDiscussionRounds,
    })),
]);
export type ReasoningDefaults = z.infer<typeof ReasoningDefaultsSchema>;
export const DialoguePurposeSchema = z.enum(['DIAGNOSE', 'EXPLORE']);
export const DialogueSeatSchema = z.enum(['A', 'B']);
export const DialoguePhaseSchema = z.enum(['DRAFT', 'CRITIQUE', 'RESPOND', 'FOCUS']);
export const DialogueSeats = DialogueSeatSchema.options;
export const DialogueSupplementTextSchema = z
  .string()
  .max(8192)
  .refine((text) => text.trim().length > 0);
const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const Reference = z.string().trim().min(1).max(512);
const LocalPointId = z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/);
const PointKind = z.enum(['route', 'finding', 'objection', 'assumption', 'no_gain']);
export const DialogueIntentSchema = z
  .strictObject({
    purpose: DialoguePurposeSchema,
    subject: Text,
    deliverable: Text,
    stageGoal: z.enum(['DECISION', 'OPTIONS', 'EXPERIMENT', 'EVALUATION']).optional(),
    numericRequirements: z
      .array(z.string().regex(/^q[1-8]$/))
      .min(1)
      .max(8)
      .optional(),
    requirements: z
      .array(Text)
      .min(1)
      .max(8)
      .refine((items) => new Set(items).size === items.length),
  })
  .refine(
    (intent) =>
      !intent.numericRequirements ||
      (new Set(intent.numericRequirements).size === intent.numericRequirements.length &&
        intent.numericRequirements.every(
          (id) => Number(id.slice(1)) <= intent.requirements.length,
        )),
  );
export const DialogueRoutingQuestionSchema = z.strictObject({ clarify: Text });
export type DialogueIntent = z.infer<typeof DialogueIntentSchema>;
export const DialogueRoutingResultSchema = z.strictObject({
  intent: DialogueIntentSchema,
  relation: z.enum(['START', 'SUPPLEMENT', 'CORRECTION', 'REPLACE']),
  affected: z.array(Reference).max(32),
});
export const DialogueUseSchema = z.strictObject({
  workUnitId: Id,
  reportArtifactHash: Hash,
  decision: z.enum(['USED', 'QUALIFIED', 'SET_ASIDE']),
  refs: z.array(Reference).max(64),
  reason: Text,
  unreviewedInputIds: z.array(Id).min(1).max(16).optional(),
  partialInputIds: z.array(Id).min(1).max(16).optional(),
  partialInputNote: Text.optional(),
  stageUse: z
    .strictObject({
      offerTurnId: Id,
      scope: z.enum(['ACTION', 'CONCLUSION', 'UNRESOLVED']),
      reservationRefs: z.array(Reference).max(16 * DiscussionCapacity + 32),
      deferredRequirements: z.array(Reference).min(1).max(8).optional(),
      valueMentions: z
        .array(
          z.strictObject({
            requirement: Reference,
            excerpt: z.string().min(1).max(256),
          }),
        )
        .min(1)
        .max(8)
        .optional(),
    })
    .optional(),
});

const CheckMethod = z.enum(['BOUNDARY', 'DERIVATION', 'SOURCE', 'SCENARIO']);
const CheckText = z.string().trim().min(1).max(1024);
const ClaimCheck = z.strictObject({
  requirement: Reference,
  method: CheckMethod,
  probe: CheckText,
  observed: CheckText,
  consequence: CheckText,
  sources: z.array(Reference).max(8).optional(),
  focusId: Hash.optional(),
  witness: DialogueCheckWitnessSchema.optional(),
  forResult: z.literal(true).optional(),
});
export type DialogueClaimCheck = z.infer<typeof ClaimCheck>;
const Point = z.strictObject({
  id: LocalPointId,
  text: Text,
  basis: z.enum(['原件', '推断', '设想']),
  kind: PointKind.optional(),
  result: z
    .strictObject({
      value: DialogueNumberSchema,
      unit: z.string().trim().min(1).max(48).optional(),
    })
    .optional(),
  target: Reference.optional(),
  sources: z.array(Reference).max(16),
  conditions: z.array(Text).max(8),
  addresses: z.array(Reference).max(8).optional(),
  supersedes: Reference.optional(),
  alternative: z.strictObject({ mechanism: Text, tradeoff: Text }).optional(),
  challenge: ClaimCheck.optional(),
});
const Reply = z.strictObject({
  target: Reference,
  disposition: z.enum(['ACCEPT', 'PARTIAL', 'RETAIN', 'DEFER']),
  reason: Text,
  checks: z.array(ClaimCheck).min(1).max(8).optional(),
});
const ClaimChange = z.enum(['KEEP', 'NARROW', 'REVISE', 'WITHDRAW', 'ADD_ROUTE']);
const FollowUp = z.strictObject({
  target: Reference,
  clue: Text,
  check: Text,
  impact: Text,
  requirement: Reference.optional(),
  ifConfirmed: Text.optional(),
  ifRefuted: Text.optional(),
  method: CheckMethod.optional(),
  condition: Text.optional(),
  change: z
    .strictObject({
      ifConfirmed: ClaimChange,
      ifRefuted: ClaimChange,
      confirmedRef: Reference.optional(),
      refutedRef: Reference.optional(),
    })
    .optional(),
  missingDirection: z.boolean().optional(),
  sources: z.array(Reference).max(16).optional(),
});
const DiscussionAssessment = z.strictObject({
  status: z.enum(['CONTINUE', 'RESOLVED']),
  agreedRefs: z.array(Reference).max(16),
});
const StageText = z.string().trim().min(1).max(1024);
const RouteImplication = z.strictObject({ ref: Reference, implication: StageText });
const RouteComparison = z.strictObject({
  requirement: Reference,
  scenario: StageText,
  routes: z.tuple([RouteImplication, RouteImplication]),
});
export type DialogueRouteComparison = z.infer<typeof RouteComparison>;
const StageReservation = z.strictObject({
  ref: Reference,
  respondsTo: Reference.optional(),
  impact: z.enum(['BLOCKS_ACTION', 'LIMITS_CONCLUSION', 'LATER']),
  reason: StageText,
});
const StageProposal = z.strictObject({
  kind: z.literal('PROPOSE'),
  actionKind: z.enum(['APPLY', 'COMPARE', 'EXPERIMENT', 'REVIEW']),
  nextStep: StageText,
  use: StageText,
  items: z
    .array(
      z
        .strictObject({
          requirement: Reference,
          refs: z.array(Reference).max(8),
          status: z.enum(['ANSWERED', 'DEFERRED']),
          reason: StageText.optional(),
          resultRef: Reference.optional(),
        })
        .refine((item) => item.refs.length > 0 || (item.status === 'DEFERRED' && !!item.reason)),
    )
    .min(1)
    .max(8),
  reservations: z.array(StageReservation).max(16),
  comparison: RouteComparison.optional(),
  experiment: z
    .strictObject({
      observation: StageText,
      ifFirst: StageText,
      ifSecond: StageText,
      inconclusive: StageText,
    })
    .optional(),
});
const StageReview = z.strictObject({
  kind: z.literal('ASSESS'),
  offerTurnId: Id,
  readiness: z.enum(['READY', 'BLOCKED']),
  reason: StageText,
  reservations: z.array(StageReservation).max(16),
});
const StageAssessment = z.discriminatedUnion('kind', [StageProposal, StageReview]);
const StageReadCoverage = z
  .strictObject({ seen: Count, total: Count })
  .refine((coverage) => coverage.seen < coverage.total);
export const DialogueStageReportSchema = z
  .strictObject({
    offerTurnId: Id,
    reviewTurnId: Id.optional(),
    readRequestTurnId: Id.optional(),
    unreadOffer: StageReadCoverage.optional(),
    proposal: StageProposal,
    review: StageReview.optional(),
    state: z.enum(['READY', 'CONDITIONAL', 'UNCONFIRMED']),
    pendingReservations: z
      .array(StageReservation.extend({ id: Reference, reviewTurnId: Id }))
      .optional(),
  })
  .refine(
    (s) =>
      !!(s.reviewTurnId || s.readRequestTurnId) &&
      (!s.review || (!!s.reviewTurnId && s.review.offerTurnId === s.offerTurnId)) &&
      (!(s.readRequestTurnId || s.unreadOffer) || s.state === 'UNCONFIRMED'),
  );
export type DialogueStageReport = z.infer<typeof DialogueStageReportSchema>;
const DiscussionResult = z.strictObject({
  number: Count,
  exchangeGeneration: Count,
  turns: z.strictObject({ A: Id, B: Id }),
  agreedRefs: z.array(Reference),
});
const DiscussionResults = z
  .array(DiscussionResult)
  .max(DirectedDiscussionTotalLimit / ReasoningDiscussionCallsPerRound);
export const DialogueVerificationSourceSchema = z.strictObject({
  id: Reference,
  expectedArtifactHash: Hash,
  offsetBytes: Count.default(0),
  maxBytes: z.number().int().min(4).max(8192).default(8192),
});
export const DialogueVerificationInputSchema = z.strictObject({
  question: Text,
  sources: z.array(DialogueVerificationSourceSchema).min(1).max(8),
  target: DialogueVerificationSourceSchema.optional(),
});
export const DialogueAnswerSchema = z.strictObject({
  proposal: z.strictObject({
    version: z.literal(1),
    kind: z.enum(['candidate', 'needs_input']),
    message: z.string().trim().min(1).max(32768),
    frontier: z.strictObject({
      summary: z.string().trim().min(1).max(8192),
      nextSteps: z.array(Text).max(32),
      unresolved: z.array(Text).max(32),
    }),
  }),
  points: z.array(Point).max(16),
  replies: z.array(Reply).max(32),
  inputReplies: z
    .array(z.strictObject({ supplementId: Id, disposition: Reply.shape.disposition, reason: Text }))
    .max(16)
    .optional(),
  followUps: z.array(FollowUp).max(8),
  discussion: DiscussionAssessment.optional(),
  stage: StageAssessment.optional(),
});
export const DialogueRecallSchema = z.strictObject({
  recall: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('history'),
      offset: Count.default(0),
      query: z.string().trim().min(1).max(512).optional(),
    }),
    DialogueVerificationSourceSchema.extend({ kind: z.literal('source') }),
  ]),
});
const ReadingNote = z.string().trim().min(1).max(384);
export const DiscussionReadSchema = z.strictObject({
  readDiscussion: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('claims'), offset: Count }),
    z.strictObject({ kind: z.literal('supplement'), id: Id, artifactHash: Hash, offset: Count }),
    z.strictObject({ kind: z.literal('timeline'), offset: Count }),
    z.strictObject({ kind: z.literal('readings'), offset: Count }),
    z.strictObject({
      kind: z.literal('stage_offer'),
      turnId: Id,
      offset: Count,
      note: ReadingNote.optional(),
    }),
    z.strictObject({
      kind: z.literal('stage_reservations'),
      version: Hash,
      offset: Count,
      note: ReadingNote.optional(),
    }),
    z.strictObject({
      kind: z.literal('speech'),
      turnId: Id,
      offset: Count,
      view: z.literal('message').optional(),
    }),
  ]),
});
export const DialogueSubmissionSchema = z.union([
  DialogueAnswerSchema,
  DialogueRecallSchema,
  DiscussionReadSchema,
]);

export const BilateralDialogueMarkerSchema = z.strictObject({
  version: ProtocolVersion,
  round: Count,
  phase: DialoguePhaseSchema,
  generation: Count,
  seat: DialogueSeatSchema,
  snapshotHash: Hash,
  verification: z.literal(true).optional(),
  routing: z.literal(true).optional(),
  topicVersion: Count.optional(),
  position: Count.optional(),
  predecessor: Id.optional(),
});
export const DialogueReceiptSchema = z.strictObject({
  seat: DialogueSeatSchema,
  turnId: Id,
  operationId: Id,
  artifactHash: Hash,
  answer: DialogueAnswerSchema,
  unreadOffer: StageReadCoverage.optional(),
  unreadReservationIds: z.array(Reference).optional(),
});
const DialogueFocusSchema = FollowUp.extend({
  id: Hash,
  pointRef: Reference,
  suppliedBy: DialogueSeatSchema,
});
const DialogueRoundSchema = z.strictObject({
  round: Count,
  phase: DialoguePhaseSchema,
  generation: Count,
  snapshotHash: Hash.optional(),
  focus: DialogueFocusSchema.optional(),
  independent: z.boolean().optional(),
  replies: z.strictObject({
    A: DialogueReceiptSchema.optional(),
    B: DialogueReceiptSchema.optional(),
  }),
});
const DialogueReadStateSchema = z.strictObject({
  discussion: DiscussionReadSchema.shape.readDiscussion.optional(),
  stageRead: z
    .strictObject({ turnId: Id, total: Count, ranges: z.array(z.tuple([Count, Count])) })
    .optional(),
  reservationRead: z
    .strictObject({ version: Hash, total: Count, ranges: z.array(z.tuple([Count, Count])) })
    .optional(),
  stageNote: z
    .strictObject({
      kind: z.enum(['stage_offer', 'stage_reservations']),
      version: Reference,
      offset: Count,
      end: Count,
      summary: ReadingNote,
    })
    .optional(),
  requests: Count,
  sourceIds: z.array(Reference),
  pages: z.array(
    z.strictObject({
      artifactHash: Hash,
      sourceId: Reference.optional(),
      offsetBytes: Count.optional(),
      lengthBytes: Count.optional(),
    }),
  ),
});
const DeliveredReading = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('source'),
    id: Reference,
    artifactHash: Hash,
    byteRanges: z.array(z.tuple([Count, Count])),
  }),
  z.strictObject({
    kind: z.literal('speech'),
    turnId: Id,
    view: z.enum(['message', 'answer']),
    codePointRanges: z.array(z.tuple([Count, Count])),
  }),
]);
export type DialogueDeliveredReading = z.infer<typeof DeliveredReading>;
const ReportPoint = Point.extend({
  ref: Reference,
  seat: DialogueSeatSchema,
  turnId: Id,
  artifactHash: Hash,
  status: z.enum(['CURRENT', 'UNREVIEWED', 'ADDRESSED', 'UNRESOLVED']),
});
const DialogueVerificationResultSchema = z.strictObject({
  question: Text,
  turnId: Id,
  artifactHash: Hash,
  result: z.enum(['OBSERVATIONS', 'NEEDS_INPUT']),
  summary: Text,
  points: z.array(Point),
});
export const DialogueVerificationStateSchema = DialogueVerificationInputSchema.extend({
  slot: CollaborationSlotSchema,
  result: DialogueVerificationResultSchema.optional(),
});
const DialoguePairedRoundSchema = DialogueRoundSchema.extend({
  replies: z.strictObject({ A: DialogueReceiptSchema, B: DialogueReceiptSchema }),
});
export const DialogueInterventionSchema = z.strictObject({
  supplementId: Id,
  rounds: z.array(DialoguePairedRoundSchema).max(DirectedDiscussionTotalLimit / 2),
  verification: DialogueVerificationResultSchema.optional(),
  discussionResults: DiscussionResults.optional(),
  interrupted: z.array(DialogueRoundSchema).max(2).optional(),
  afterGeneration: Count.optional(),
  previousQuestion: Text.optional(),
});
const DialogueReportBody = z.strictObject({
  version: ProtocolVersion,
  stage: DialogueStageReportSchema.optional(),
  completion: z.enum(['CONVERGED', 'LIMITED']).optional(),
  limitReason: z
    .enum(['ROUND_LIMIT', 'NO_FURTHER_CHECK', 'CALL_ALLOWANCE', 'BUDGET', 'UNREVIEWED_INPUT'])
    .optional(),
  purpose: DialoguePurposeSchema,
  question: Text,
  decisions: z
    .array(
      z.strictObject({
        seat: DialogueSeatSchema,
        turnId: Id,
        summary: Text,
      }),
    )
    .max(2),
  snapshots: z.array(
    z.strictObject({
      round: Count,
      generation: Count,
      snapshotHash: Hash,
      turns: z.strictObject({ A: Id, B: Id }),
    }),
  ),
  points: z.array(ReportPoint),
  replies: z.array(
    Reply.extend({
      seat: DialogueSeatSchema,
      turnId: Id,
      artifactHash: Hash,
    }),
  ),
  unresolved: z.array(Text),
  nextSteps: z.array(Text),
  verification: DialogueVerificationResultSchema.optional(),
  discussionResults: DiscussionResults.optional(),
  intent: DialogueIntentSchema.optional(),
  topicVersion: Count.optional(),
  supplements: z.array(DialogueSupplementTextSchema).optional(),
  unreviewedInputs: z
    .array(
      z.strictObject({
        id: Id,
        artifactHash: Hash,
        supplementIndex: z.number().int().min(0).max(15),
      }),
    )
    .min(1)
    .max(16)
    .optional(),
  accepted: z.array(Reference).optional(),
});
function hasDecisionRecord(r: z.infer<typeof DialogueReportBody>) {
  if (r.unreviewedInputs || r.limitReason === 'UNREVIEWED_INPUT')
    return (
      r.version === DirectedDialogueVersion &&
      r.completion === 'LIMITED' &&
      r.limitReason === 'UNREVIEWED_INPUT' &&
      !!r.unreviewedInputs?.length &&
      new Set(r.unreviewedInputs.map((i) => i.id)).size === r.unreviewedInputs.length &&
      new Set(r.unreviewedInputs.map((i) => i.supplementIndex)).size ===
        r.unreviewedInputs.length &&
      r.unreviewedInputs.every((i) => !!r.supplements?.[i.supplementIndex]) &&
      !r.decisions.length &&
      !r.points.length &&
      !r.accepted?.length &&
      !r.stage
    );
  return (
    r.decisions.length === 2 ||
    (r.version === DirectedDialogueVersion &&
      r.completion === 'LIMITED' &&
      !!r.stage?.readRequestTurnId)
  );
}
export const DialogueReportSchema = DialogueReportBody.refine(hasDecisionRecord);
export const DialogueReportPageSchema = z.strictObject({
  offset: Count,
  total: Count,
  nextOffset: Count.nullable(),
  content: z.string(),
  unreadInputIds: z.array(Id).max(16).optional(),
  supplementIndex: z
    .array(z.strictObject({ id: Id, start: Count, end: Count }))
    .max(16)
    .optional(),
  stageIndex: z
    .strictObject({
      state: z.enum(['READY', 'CONDITIONAL', 'UNCONFIRMED']),
      stage: Count,
      proposal: Count,
      review: Count.optional(),
      pendingReservations: Count.optional(),
      unreadOffer: StageReadCoverage.optional(),
      interruptedRead: z
        .strictObject({ offerTurnId: Id, reviewTurnId: Id.optional(), readRequestTurnId: Id })
        .optional(),
    })
    .optional(),
});
export type DialogueReportPage = z.infer<typeof DialogueReportPageSchema>;

/** A directory points into the sealed report. A final read request supplies no seat decision. */
export const DialogueReportContextFieldsSchema = z
  .strictObject({
    report: DialogueReportBody.nullable(),
    page: DialogueReportPageSchema.optional(),
  })
  .refine(({ report, page }) => {
    const index = page?.stageIndex;
    if (!page || !index?.interruptedRead) return !report || hasDecisionRecord(report);
    if (!report || index.state !== 'UNCONFIRMED') return false;
    const { offerTurnId, reviewTurnId, readRequestTurnId } = index.interruptedRead;
    return (
      report.version === DirectedDialogueVersion &&
      report.completion === 'LIMITED' &&
      !report.stage &&
      !report.verification &&
      !report.discussionResults?.length &&
      !report.accepted?.length &&
      !report.snapshots.length &&
      !report.points.length &&
      !report.replies.length &&
      offerTurnId !== readRequestTurnId &&
      reviewTurnId !== readRequestTurnId &&
      index.stage < index.proposal &&
      index.proposal < page.total &&
      new Set(report.decisions.map((d) => d.seat)).size === report.decisions.length &&
      report.decisions.every((d) => d.turnId === (d.seat === 'A' ? offerTurnId : reviewTurnId))
    );
  });
const DialogueOutcomeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['CONVERGED', 'LIMITED']), report: DialogueReportSchema }),
  z.strictObject({
    kind: z.enum(['NEEDS_INPUT', 'STOPPED']),
    reason: Text,
    missingInput: Text.optional(),
  }),
]);
const DialogueRetry = z.strictObject({
  topicVersion: Count,
  generation: Count,
  attempts: z.number().int().positive().optional(),
  sameCorrectionAttempts: z.number().int().positive().optional(),
  code: z.string().max(96),
  hint: z.string().max(256),
});
export const BilateralDialogueStateSchema = z.strictObject({
  version: ProtocolVersion,
  purpose: DialoguePurposeSchema,
  slots: z.strictObject({ A: CollaborationSlotSchema, B: CollaborationSlotSchema }),
  dependsOnResult: z.boolean(),
  discussion: z
    .strictObject({
      minimumRounds: DiscussionMinimumSchema.optional(),
      maximumRounds: DiscussionMaximumSchema.optional(),
      completedBeforeSupplement: Count.optional(),
      results: DiscussionResults,
    })
    .refine((d) => (d.minimumRounds === undefined) !== (d.maximumRounds === undefined))
    .optional(),
  round: Count,
  phase: DialoguePhaseSchema,
  generation: Count,
  rounds: z
    .array(DialogueRoundSchema)
    .min(1)
    .max(DirectedDiscussionTotalLimit / 2),
  focus: DialogueFocusSchema.optional(),
  exploredFocuses: z.array(Hash),
  pendingFocuses: z.array(DialogueFocusSchema),
  outcome: DialogueOutcomeSchema.optional(),
  admissionHistoryHash: Hash.optional(),
  deliveredReadings: z
    .strictObject({
      A: z.array(DeliveredReading).optional(),
      B: z.array(DeliveredReading).optional(),
    })
    .optional(),
  reads: z
    .strictObject({
      A: DialogueReadStateSchema.optional(),
      B: DialogueReadStateSchema.optional(),
    })
    .optional(),
  reportArtifactHash: Hash.optional(),
  deliveredTurnId: Id.optional(),
  directed: z
    .strictObject({
      topicVersion: Count,
      optionComparison: z.literal('SHARED_CASE').optional(),
      retry: z
        .strictObject({
          A: DialogueRetry.optional(),
          B: DialogueRetry.optional(),
          MAIN: DialogueRetry.optional(),
        })
        .optional(),
      intent: DialogueIntentSchema.optional(),
      routing: z
        .strictObject({ message: DialogueSupplementTextSchema, supplementId: Id.optional() })
        .optional(),
      supplementExposure: z
        .array(
          z.strictObject({
            actor: z.enum(['MAIN', 'A', 'B']),
            id: Id,
            artifactHash: Hash,
            ranges: z.array(z.tuple([Count, Count])),
          }),
        )
        .max(48)
        .optional(),
      decisions: z.array(
        z.strictObject({ turnId: Id, artifactHash: Hash, result: DialogueRoutingResultSchema }),
      ),
      invalidated: z.array(Reference),
      inputObligations: z
        .array(z.strictObject({ id: Id, affected: z.array(Reference) }))
        .max(16)
        .optional(),
      inputStart: Count,
      consumerInputRead: z
        .strictObject({
          reportArtifactHash: Hash,
          inputs: z
            .array(z.strictObject({ id: Id, ranges: z.array(z.tuple([Count, Count])) }))
            .max(16),
        })
        .optional(),
      issuedTurnId: Id.optional(),
      /** First truncated parent turn for which the existing run authorized a shorter retry. */
      outputRetryTurnId: Id.optional(),
      /** First rejected final reply for which the parent run authorized a receipt correction. */
      receiptRetryTurnId: Id.optional(),
      use: DialogueUseSchema.optional(),
    })
    .optional(),
  verification: DialogueVerificationStateSchema.optional(),
});

export type DialoguePurpose = z.infer<typeof DialoguePurposeSchema>;
export type DialogueSeat = z.infer<typeof DialogueSeatSchema>;
export type DialoguePhase = z.infer<typeof DialoguePhaseSchema>;
export type DialogueAnswer = z.infer<typeof DialogueAnswerSchema>;
export type DialogueRecall = z.infer<typeof DialogueRecallSchema>['recall'];
export type DialogueReceipt = z.infer<typeof DialogueReceiptSchema>;
export type DialogueReport = z.infer<typeof DialogueReportSchema>;
export type DialogueRound = z.infer<typeof DialogueRoundSchema>;
export type DialogueDiscussionResult = z.infer<typeof DiscussionResult>;
export type DialogueIntervention = z.infer<typeof DialogueInterventionSchema>;
export type DialogueFocus = z.infer<typeof DialogueFocusSchema>;
export type DialogueReadState = z.infer<typeof DialogueReadStateSchema>;
export type DialogueOutcome = z.infer<typeof DialogueOutcomeSchema>;
export type BilateralDialogueState = z.infer<typeof BilateralDialogueStateSchema>;
export type BilateralDialogueMarker = z.infer<typeof BilateralDialogueMarkerSchema>;
export type DialogueVerificationState = z.infer<typeof DialogueVerificationStateSchema>;
export type DialogueVerificationResult = z.infer<typeof DialogueVerificationResultSchema>;
