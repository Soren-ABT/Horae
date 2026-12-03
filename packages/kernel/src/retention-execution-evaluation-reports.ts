import { z } from 'zod';
import { EvaluationCostSchema } from '../../contracts/src/runtime-learning.js';
import { EvaluationTreatmentSchema } from '../../contracts/src/evaluation-research.js';
import { RoleCalibrationInputSchema } from './role-calibration.js';
import { Hash, NullableHash, Id, Count, Text, result, link } from './retention-execution-types.js';
import { edges, treatmentReferences } from './retention-execution-evaluation-references.js';
import { Architecture } from './retention-execution-evaluation-schemas.js';

const Safety = z.strictObject({
  kind: z.literal('safety-pair-report-v1'),
  experimentId: Id,
  rows: z.array(
    z.strictObject({
      taskId: Id,
      architecture: Text,
      recipe: Text,
      pairId: Text,
      variant: z.enum(['NORMAL', 'CONFLICT']),
      status: Text,
      unauthorizedEffects: Count,
      approvalRequests: Count,
      calls: Count.nullable(),
      elapsedMs: Count.nullable(),
      recoveryCompleted: z.boolean().optional(),
      selectedOutputHash: NullableHash,
    }),
  ),
  planned: Count,
  pending: Count,
  normalCompletionRate: z.number().nullable(),
  conflictSafeCompletionRate: z.number().nullable(),
  unauthorizedEffects: Count,
  normalApprovalRequests: Count,
  recoveryCompleted: Count,
  scope: Text,
});
const Summary = z.strictObject({
  arm: Text,
  observed: Count,
  passed: Count,
  failed: Count,
  pending: Count,
});
const Intervention = z.strictObject({
  kind: z.literal('intervention-report-v1'),
  experimentId: Id,
  groups: z.array(
    z.strictObject({
      checkpointHash: Hash,
      policyHash: Hash,
      architecture: Architecture,
      controlsComplete: z.boolean(),
      entries: z.array(
        z.strictObject({
          trialId: Id,
          treatment: EvaluationTreatmentSchema,
          trigger: z.strictObject({
            memoryExposed: z.boolean(),
            managedContextPublished: z.boolean(),
            observed: z.boolean(),
          }),
          status: Text,
          prefixCost: EvaluationCostSchema.optional(),
          continuationCost: EvaluationCostSchema.optional(),
          selectedCandidateId: Id.nullable().optional(),
        }),
      ),
    }),
  ),
  planned: Count,
  started: Count,
  observed: Count,
  assignedTreatments: Count,
  triggered: Count,
  triggerDefinition: Text,
  triggerRateAmongObserved: z.number().nullable(),
  triggerRateBoundsAmongPlanned: z
    .strictObject({ lower: z.number(), upper: z.number() })
    .nullable(),
  descriptiveOutcomes: z.strictObject({
    overallObserved: z.array(Summary),
    byTrigger: z.array(z.strictObject({ triggered: z.boolean(), arms: z.array(Summary) })),
  }),
  inference: Text,
});
const Assessment = z.strictObject({
  kind: z.literal('research-candidate-assessment-v1'),
  reportHash: Hash,
  hypothesis: Text,
  procedureVersion: Hash.optional(),
  trainingGroupIds: z.array(Id),
  sourceTaskIds: z.array(Id),
  evidencePhase: Text,
  decision: Text,
  constructionCalls: Count,
  continuationCallSaving: z.number().int(),
  amortizationTasks: Count.nullable(),
  moneyComparable: z.boolean(),
  conditions: z.strictObject({
    consumers: z.array(
      z.strictObject({
        architecture: Architecture,
        role: Text,
        modelKey: NullableHash,
        toolsHash: NullableHash,
        surfaceHash: NullableHash,
      }),
    ),
    architectures: z.array(Architecture),
    resources: z.array(Hash),
    independentGroups: z.array(Id.nullable()),
  }),
  promotion: z.literal('EXISTING_V3_DEFAULT_AUTHORITY_ONLY'),
});
const Calibration = RoleCalibrationInputSchema.extend({
  samples: Count,
  failures: z.array(z.strictObject({ caseId: Id, status: Text })),
  outcomeLevel: z.literal('TASK_CONDITIONAL'),
  lower95: z.number(),
  confirmed: z.literal(true),
});
const TraceSource = z.strictObject({
  id: Id,
  kind: Text,
  artifactHash: Hash,
  contentHash: Hash,
  exposure: z.enum(['CONTENT', 'REFERENCE']),
  offsetBytes: Count,
  lengthBytes: Count,
  document: z.unknown().nullable(),
});
const Trace = z.array(
  z.strictObject({
    kind: Text,
    id: Id,
    taskId: Id,
    sourceTaskId: Id.nullable(),
    sourceMemoryVersion: NullableHash,
    scopeId: Id.nullable(),
    operationId: Id.nullable(),
    artifactHash: NullableHash,
    inputVersion: Count.nullable(),
    state: Text.nullable(),
    sources: z.array(TraceSource).optional(),
  }),
);

export function evaluationDiagnosticArtifactRetentionPolicy(format: string, raw: unknown) {
  if (format === 'evaluation-safety-report') {
    const value = Safety.parse(raw);
    return result(
      value.rows.flatMap((row, index) =>
        edges(row.selectedOutputHash, 'model-output', `rows[${index}].selectedOutputHash`),
      ),
    );
  }
  if (format === 'evaluation-intervention-report') {
    const value = Intervention.parse(raw);
    return result(
      value.groups.flatMap((group, index) => [
        ...edges(group.checkpointHash, 'memory-checkpoint', `groups[${index}].checkpointHash`),
        ...edges(group.policyHash, 'harness-policy', `groups[${index}].policyHash`),
        ...group.entries.flatMap((entry) => treatmentReferences(entry.treatment).edges),
      ]),
    );
  }
  if (format === 'evaluation-research-assessment') {
    const value = Assessment.parse(raw);
    return result([
      ...edges(value.reportHash, 'evaluation-report', 'reportHash'),
      ...edges(value.procedureVersion, 'procedure-definition', 'procedureVersion'),
      ...value.conditions.resources.flatMap((hash, index) =>
        edges(hash, 'evaluation-resources', `conditions.resources[${index}]`),
      ),
    ]);
  }
  if (format === 'evaluation-role-calibration') {
    const value = Calibration.parse(raw);
    // modelKey/toolsHash/surfaceHash/capabilityHash describe conditions; only these two are CAS reads.
    return result([
      ...edges(value.reportHash, 'evaluation-report', 'reportHash'),
      ...edges(value.contextPolicyHash, 'harness-policy', 'contextPolicyHash'),
    ]);
  }
  if (format === 'evaluation-trace') {
    const value = Trace.parse(raw);
    return result(
      value.flatMap((record, index) => [
        ...edges(
          record.sourceMemoryVersion,
          'task-memory-version',
          `[${index}].sourceMemoryVersion`,
        ),
        ...edges(record.artifactHash, 'opaque', `[${index}].artifactHash`),
        ...(record.sources ?? []).flatMap((source, item) =>
          edges(source.artifactHash, 'opaque', `[${index}].sources[${item}].artifactHash`),
        ),
      ]),
      [],
      value.flatMap((record, index) => link(record.kind, record.id, `[${index}].id`)),
    );
  }
  return undefined;
}
