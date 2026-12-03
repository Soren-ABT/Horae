import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import type { ExecutionJob } from './user-execution.js';
import type { UserToolRequest } from './user-task-tools.js';
import { z } from 'zod';
const Id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:@-]+$/);
const Text = z.string().trim().min(1).max(2048);
export const WorkPurposeSchema = z.enum([
  'COVERAGE',
  'CANDIDATE_EXPLORATION',
  'DEPENDENCY_IMPLEMENTATION',
]);
export const VersionedInputSchema = z.strictObject({ id: Id, artifactHash: Hash });
export const CompositionCheckSchema = z.strictObject({
  id: Id,
  criterionIds: z.array(Id).min(1).max(32),
  description: Text,
  scope: z.enum(['COMBINATION', 'INPUTS']).optional(),
  inputIds: z.array(Id).max(32),
  checkerPath: z.string().min(1).max(1024),
  checkerHash: Hash,
  checkerVersion: Text,
});
export const QualityObjectiveSchema = z.strictObject({
  id: Id,
  quantity: Text,
  unit: Text,
  direction: z.enum(['MINIMIZE', 'MAXIMIZE']),
  minimumImprovement: z.number().finite().nonnegative().default(0),
  checkerPath: z.string().min(1).max(1024),
  checkerHash: Hash,
  checkerVersion: Text,
});
export const WorkPlanInputSchema = z.strictObject({
  expectedVersion: Hash.nullable(),
  inputs: z.array(VersionedInputSchema).max(32).default([]),
  assignments: z
    .array(
      z.strictObject({
        criterionId: Id,
        owner: z.enum(['ROOT', 'WORK', 'DEFERRED']),
        workIds: z.array(Id).max(32).default([]),
        reason: Text,
      }),
    )
    .min(1)
    .max(128),
  premises: z
    .array(
      z.strictObject({
        id: Id,
        statement: Text,
        status: z.enum(['UNCHECKED', 'SUPPORTED', 'CONTESTED']),
        witnessHashes: z.array(Hash).max(16).default([]),
      }),
    )
    .max(32)
    .default([]),
  works: z
    .array(
      z.strictObject({
        id: Id,
        criterionIds: z.array(Id).min(1).max(32),
        purpose: WorkPurposeSchema,
        method: Text,
        inputVersions: z.array(VersionedInputSchema).max(32).default([]),
        dependencies: z.array(Id).max(32).default([]),
      }),
    )
    .max(32)
    .default([]),
  composition: z.array(CompositionCheckSchema).max(32).default([]),
  objective: QualityObjectiveSchema.nullable().default(null),
  deadlineAt: z.number().int().positive().nullable().default(null),
});
export type WorkPlanInput = z.infer<typeof WorkPlanInputSchema>;
export interface WorkPlanRecord extends WorkPlanInput {
  taskId: string;
  version: string;
  generation: number;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  operationId: string;
  createdSequence: number;
}
export const WorkContractResponseSchema = z.strictObject({
  packetHash: Hash,
  status: z.enum(['ACCEPT', 'GAP', 'REFUSE', 'PROPOSE_CHANGE']),
  reason: Text,
  missingInputs: z.array(Text).max(16).default([]),
});
export const NextActionSchema = z.strictObject({
  action: z.enum([
    'CONTINUE',
    'READ',
    'VERIFY',
    'CONSULT',
    'DELEGATE',
    'INTEGRATE',
    'DELIVER',
    'STOP',
  ]),
  criterionIds: z.array(Id).max(32),
  reason: Text,
  expectedContribution: Text,
  estimatedCalls: z.number().int().min(0).max(200),
  missingInputs: z.array(Text).max(16).default([]),
  coupledWork: z.boolean().default(false),
});
export const ComparisonActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('PREDICT'),
    id: Id,
    baselineCandidateId: Id.nullable(),
    change: Text,
    prediction: Text,
    discrimination: Text,
    conditions: z.array(Text).min(1).max(16),
    excludedConditions: z.array(Text).max(16).default([]),
  }),
  z.strictObject({
    kind: z.literal('RESULT'),
    id: Id,
    candidateId: Id.nullable(),
    outcome: z.enum(['IMPROVED', 'UNCHANGED', 'FAILED', 'INCONCLUSIVE']),
    failureStage: Text.nullable(),
    confounds: z.array(Text).max(16),
    measurementKind: z.enum(['REPLAY', 'NEW_MEASUREMENT', 'NEW_CONDITIONS']),
    sourceObjectIds: z.array(Id).max(16).default([]),
  }),
]);
/** Metadata travels in normal work returns; accepting a packet never requires its own model call. */
export const CoordinationProposalSchema = z.strictObject({
  plan: WorkPlanInputSchema.optional(),
  response: WorkContractResponseSchema.optional(),
  decision: NextActionSchema.optional(),
  comparisons: z.array(ComparisonActionSchema).max(4).optional(),
  validation: z
    .array(z.strictObject({ objectId: Id, version: Hash }))
    .max(8)
    .optional(),
});
export type CoordinationProposal = z.infer<typeof CoordinationProposalSchema>;
/** Emitted by the pinned, actually executed checker, not supplied as a model score. */
export const CompositionReportSchema = z.strictObject({
  version: z.literal(1),
  workspaceRevisionHash: Hash.nullable(),
  dossierHash: Hash.nullable().default(null),
  inputs: z.array(VersionedInputSchema).max(32).default([]),
  checks: z
    .array(
      z.strictObject({
        id: Id,
        status: z.enum(['PASS', 'FAIL', 'INCONCLUSIVE']),
        diagnostic: Text,
        failureInput: z.string().max(2048).nullable().default(null),
      }),
    )
    .max(32),
  measurements: z
    .array(
      z.strictObject({
        id: Id,
        quantity: Text,
        unit: Text,
        value: z.number().finite(),
        uncertainty: z.number().finite().nonnegative(),
        observationIds: z.array(Id).min(1).max(128),
      }),
    )
    .max(8)
    .default([]),
});
export interface CoordinationView {
  actionChoices?: unknown;
  checks?: Array<{
    id: string;
    status: 'NOT_CHECKED' | 'PASS' | 'FAIL' | 'INCONCLUSIVE';
    diagnostic: string;
    failureInput: string | null;
    reportHash: string | null;
  }>;
  decisions?: unknown[];
  roleSuggestions?: unknown[];
  timing?: WorkTimingView;
  enabled: boolean;
  plan: WorkPlanRecord | null;
  stale: boolean;
  coverage: Array<{ criterionId: string; owner: string; workIds: string[]; status: string }>;
  conflicts: Array<{ scopeId: string; status: string; reason: string }>;
  nextAction: string;
  instruction: string;
  clock: {
    startedAt: number;
    observedAt: number;
    deadlineAt: number | null;
    remainingMs: number | null;
  };
  comparisons: unknown[];
}

/** Observable timings; absent endpoints retain unknown durations. */
export interface WorkTimingView {
  calls: Array<{
    operationId: string;
    stage: string;
    queueMs: number | null;
    executionMs: number | null;
    status: string;
  }>;
  tools: Array<{ requestId: string; status: UserToolRequest['state']; elapsedMs: number | null }>;
  jobs: Array<{ jobId: string; outcome: ExecutionJob['outcome']; elapsedMs: number | null }>;
  userWaits: Array<{ start: number; end: number | null; kind: string }>;
  remainingTurnsMeaning: string;
  totalsMayOverlap: boolean;
  instruction: string;
  progress: Array<{ sequence: number; kind: string; at: number }>;
}
