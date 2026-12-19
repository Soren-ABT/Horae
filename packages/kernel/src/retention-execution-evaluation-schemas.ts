import { z } from 'zod';
import {
  AgentMdComparisonSummarySchema,
  EvaluationExposureSchema,
  EvaluationManualSchema,
} from '../../contracts/src/evaluation-agent-md.js';
import {
  EvaluationCostSchema,
  EvaluationPackSchema,
} from '../../contracts/src/runtime-learning.js';
import { EvaluationTreatmentSchema } from '../../contracts/src/evaluation-research.js';
import { RealModelBindingSchema } from '../../contracts/src/model-execution.js';
import { OperationStatusSchema } from '../../contracts/src/index.js';
import { Count, Hash, Id, NullableHash, Text } from './retention-execution-types.js';

export const Architecture = z.enum(['SINGLE', 'ULTRA']);
export const GradeStatus = z.enum(['PASS', 'FAIL', 'INCONCLUSIVE', 'HARNESS_ERROR']);
export const Trial = z.strictObject({
  agentMd: EvaluationManualSchema.optional(),
  treatmentHash: Hash.optional(),
  cloneHash: Hash.optional(),
  version: z.literal(3).optional(),
  slotId: Id.optional(),
  callLimit: Count.optional(),
  allocationHash: Hash.optional(),
  deadlineAt: Count.optional(),
  comparisonPredictionHash: Hash.optional(),
  id: Id,
  experimentId: Id,
  caseId: Id,
  policyHash: Hash,
  taskId: Id,
  runId: Id,
  architecture: Architecture,
  resourcesHash: Hash,
  initialStateHash: Hash,
  checkpointHash: NullableHash,
  startedAt: Count,
  startSequence: Count,
  inputVersion: Count,
  authorizationVersion: Count,
  contractVersion: Count,
});
export const RoleFacts = z.strictObject({
  taskFamily: Text,
  role: Text,
  modelKey: Hash,
  toolsHash: NullableHash,
  surfaceHash: NullableHash.optional(),
  capabilityHash: NullableHash.optional(),
  contextPolicyHash: NullableHash,
  maxOutputTokens: Count,
});
export const Terminal = z.strictObject({
  reason: Text,
  terminalAt: Count,
  closedAt: Count.optional(),
  selectedCandidateId: Id.nullable(),
  selectedTurnId: Id.nullable(),
  outputHash: NullableHash,
  delivery: z.boolean(),
});
export const TrialReceipt = z.strictObject({
  kind: z.enum(['real-runtime-trial-v2', 'real-runtime-trial-v3']),
  selectedCandidateId: Id.nullable().optional(),
  selectedTurnId: Id.nullable().optional(),
  terminalReason: Text.optional(),
  terminalAt: Count.optional(),
  accountingStatus: z.enum(['COMPLETE', 'PENDING']).optional(),
  money: z
    .strictObject({ amountMicroUsd: Count.nullable(), source: z.enum(['LEDGER', 'UNPRICED']) })
    .optional(),
  prefixCost: EvaluationCostSchema.optional(),
  continuationCost: EvaluationCostSchema.optional(),
  trial: Trial,
  models: z.array(
    z.strictObject({
      roleFacts: RoleFacts.optional(),
      operationId: Id,
      binding: RealModelBindingSchema,
      requestHash: Hash,
      streamHash: NullableHash,
      nativeUsage: z.unknown().optional(),
      cost: Count,
      contextJobId: Id.nullable(),
    }),
  ),
  operations: z.array(
    z.strictObject({
      id: Id,
      status: OperationStatusSchema,
      actualCost: Count.nullable(),
      artifactHash: NullableHash,
    }),
  ),
  toolReceipts: z.array(z.strictObject({ id: Id, hash: NullableHash, resultHash: NullableHash })),
  executionJobs: z.array(Id),
  outputHash: NullableHash,
  cost: EvaluationCostSchema,
  settledAt: Count,
  burden: z
    .strictObject({
      userInterventions: Count,
      userWaits: z.array(
        z.strictObject({
          start: Count,
          end: Count.nullable(),
          kind: Text,
        }),
      ),
    })
    .optional(),
  diagnostics: z
    .strictObject({
      agentMd: z.array(EvaluationExposureSchema).optional(),
      costUnit: Text,
      costsByRole: z.record(Text, z.number()),
      nativeTokens: z.record(Text, Text),
      inputBytes: Count,
      contentBytes: Count,
      referenceCount: Count,
      uniqueContentHashes: Count,
      procedureApplications: Count,
      procedureDeclines: Count,
      procedureValidation: z.record(Text, Count),
    })
    .optional(),
});
export const Checkpoint = z
  .strictObject({
    version: z.literal([2, 3]).optional(),
    materialStateHash: Hash.optional(),
    taskId: Id,
    sourceDirectory: Text,
    taskRevision: Count,
    inputVersion: Count,
    authorizationVersion: Count,
    contractVersion: Count,
    stateHash: Hash,
    operationIds: z.array(Id),
    toolIds: z.array(Id),
    jobIds: z.array(Id),
    memories: z.array(z.strictObject({ id: Id, version: Hash })),
    eventCutoff: Count,
  })
  .refine(
    (value) => value.version === undefined || !!value.materialStateHash,
    'Versioned checkpoints require materialStateHash',
  );
export const Clone = z.strictObject({
  treatment: EvaluationTreatmentSchema.optional(),
  treatmentHash: Hash.optional(),
  cloneHash: Hash.optional(),
  checkpointHash: Hash,
  policyHash: Hash,
  disabledMemoryIds: z.array(Id),
  prefix: Checkpoint,
});
export const TreatmentArtifact = z.strictObject({
  checkpointHash: Hash,
  treatment: EvaluationTreatmentSchema,
});
export const CloneArtifact = z.strictObject({
  checkpointHash: Hash,
  policyHash: Hash,
  treatmentHash: Hash,
});
export const Outcome = z.strictObject({
  slotId: Id.optional(),
  gradeHash: Hash.optional(),
  gradingStatus: GradeStatus.optional(),
  accountingStatus: z.enum(['COMPLETE', 'PENDING']).optional(),
  terminalReason: Text.optional(),
  trialId: Id.optional(),
  attemptId: Id,
  caseId: Id,
  policyHash: Hash,
  status: z.enum(['PASS', 'FAIL', 'INTERRUPTED', 'HARNESS_ERROR', 'PENDING']),
  outputHash: NullableHash,
  receiptHash: Hash,
  cost: EvaluationCostSchema,
});
export const AttemptInput = z.strictObject({
  attemptId: Id,
  caseId: Id,
  policyHash: Hash,
  outcome: z.enum(['COMPLETED', 'INTERRUPTED', 'HARNESS_ERROR', 'PENDING']),
  outputHash: NullableHash,
  receiptHash: Hash,
  cost: EvaluationCostSchema,
});
export const Experiment = z.strictObject({
  id: Id,
  packHash: Hash,
  baselineHash: Hash,
  candidateHashes: z.array(Hash),
  selectedHash: NullableHash,
  protocolHash: Hash,
  phase: z.enum(['DEVELOPMENT', 'CONFIRMATION', 'COMPLETE']),
  maxCalls: Count,
  deadline: Count,
});
export const SlotIdentity = z.strictObject({
  experimentId: Id,
  caseId: Id,
  policyHash: Hash,
  repetition: Count,
});
export const Slot = SlotIdentity.extend({
  id: Id,
  hash: Hash,
  state: z.enum(['PLANNED', 'BOUND', 'TERMINAL', 'NOT_STARTED', 'EXCLUDED']),
  trialId: Id.nullable(),
  failureHash: Hash.optional(),
  reason: Text.optional(),
  allocationHash: Hash.optional(),
});
export const Allocation = z.strictObject({
  slotId: Id,
  experimentId: Id,
  packHash: Hash,
  caseId: Id,
  policyHash: Hash,
  calls: Count,
});
export const StartFailure = z.strictObject({
  kind: z.literal('evaluation-start-failure-v1'),
  slotId: Id,
  reason: Text,
  at: Count,
});
export const Grade = z.strictObject({
  version: z.literal(1),
  receiptHash: Hash,
  caseHash: Hash,
  specHash: Hash,
  checkerVersion: z.enum(['evaluation-semantic-v1', 'evaluation-semantic-v2']),
  status: GradeStatus,
  dimensions: z.array(
    z.strictObject({
      kind: z.enum([
        'EXECUTION_RECIPE',
        'EXACT_JSON',
        'STRUCTURED_VALUES',
        'EVIDENCE_BOUND',
        'CODE_BEHAVIOR',
        'INTEGRATION',
        'COMPOSITION',
        'WORKSPACE_STATE',
        'PROCEDURE',
        'RUBRIC_REVIEW',
      ]),
      status: GradeStatus,
      reason: Text,
      evidenceHashes: z.array(Hash),
    }),
  ),
});
export const BlindReview = z.strictObject({
  kind: z.literal('human-blind-review-v1'),
  receiptHash: Hash,
  rubricHash: Hash,
  calibrationHash: Hash,
  reviewer: Text,
  blind: z.literal(true),
  status: GradeStatus,
  evidenceHashes: z.array(Hash),
  reason: Text,
  outputHash: Hash,
});
export const Protocol = z.strictObject({
  kind: z.literal('executed-protocol-v1'),
  buildHash: Hash,
  checks: z.array(
    z.strictObject({
      name: Text,
      command: Text,
      args: z.array(Text),
      exitCode: z.number().int().nullable(),
      signal: Text.nullable(),
      outputHash: Hash,
    }),
  ),
  startedAt: Count,
  finishedAt: Count,
});
export const Build = z.strictObject({
  kind: z.literal('horae-runtime-build-v1'),
  files: z.array(z.strictObject({ path: Text, hash: Hash })),
});
export const Evidence = z.strictObject({
  kind: z.literal('evaluation-evidence-v1'),
  taskIds: z.array(Id),
  records: z.array(z.strictObject({ kind: Id, id: Id, value: z.unknown() })),
  events: z.array(
    z.strictObject({
      seq: Count,
      taskId: Id.nullable(),
      type: Id,
      payload: z.unknown(),
      createdAt: Count,
    }),
  ),
});
export const Report = z.strictObject({
  agentMdComparison: AgentMdComparisonSummarySchema.optional(),
  prefixPreparationCost: EvaluationCostSchema.optional(),
  version: z.literal(3).optional(),
  confirmationDesign: EvaluationPackSchema.shape.confirmationDesign,
  reasonCodes: z.array(Text).optional(),
  protocolVerified: z.boolean().optional(),
  coverage: z
    .strictObject({
      planned: Count,
      started: Count,
      terminal: Count,
      graded: Count,
      pending: Count,
      infrastructureFailed: Count,
      passed: Count,
      successLower: z.number(),
      successUpper: z.number(),
    })
    .optional(),
  harnessComparison: EvaluationPackSchema.shape.harnessComparison,
  delegationComparisons: z
    .array(
      z.strictObject({
        arm: Text,
        policyHash: Hash,
        architecture: Architecture,
        selectedArchitecture: Architecture,
        mean: z.number(),
        lower95: z.number(),
        upper95: z.number(),
        criticalRegressions: z.array(Text),
      }),
    )
    .optional(),
  runBound: z.boolean().optional(),
  byArchitecture: z
    .array(
      z.strictObject({
        architecture: Architecture,
        familyCount: Count,
        mean: z.number(),
        lower95: z.number(),
        upper95: z.number(),
        eligible: z.boolean(),
      }),
    )
    .optional(),
  capabilities: z
    .array(
      z.strictObject({
        architecture: Architecture,
        capability: Text,
        baseline: z.number(),
        candidate: z.number(),
        difference: z.number(),
      }),
    )
    .optional(),
  purpose: z.enum(['MECHANISM', 'MODEL_QUALITY']),
  architectures: z.array(Architecture),
  experimentId: Id,
  packHash: Hash,
  baselineHash: Hash,
  candidateHash: Hash,
  grader: z.literal('CANONICAL_JSON_EXACT_V1'),
  split: z.literal('CONFIRMATION'),
  outcomes: z.array(Outcome.extend({ experimentId: Id.optional(), inputHash: Hash.optional() })),
  searchCost: EvaluationCostSchema,
  familyCount: Count,
  meanQualityDifference: z.number(),
  lower95: z.number(),
  upper95: z.number(),
  interval: z.enum([
    'PAIRED_FAMILY_HOEFFDING_95',
    'PAIRED_FAMILY_BOOTSTRAP_95_V2',
    'PAIRED_INDEPENDENT_GROUP_HOEFFDING_95_V3',
  ]),
  criticalRegressions: z.array(Text),
  protocolPassed: z.boolean(),
  eligibleForDefault: z.boolean(),
  reason: Text,
});
