import { z } from 'zod';
import {
  EvaluationCaseSchema,
  EvaluationPackSchema,
} from '../../contracts/src/runtime-learning.js';
import { EvaluationTaskCardSchema } from '../../contracts/src/evaluation-tasks.js';
import { EvaluationGraderSchema } from './evaluation-grading.js';
import { ExecutionEnvironmentSchema } from '../../contracts/src/execution.js';
import { KnowledgeBindingSchema } from '../../contracts/src/knowledge.js';
import { ProjectManifestSchema } from '../../contracts/src/project.js';
import { WorkspaceRevisionSchema } from '../../contracts/src/workspace.js';
import { ResourcePreferencesSchema, FrozenResourcePoolSchema } from './retention-user-resources.js';
import { knowledgeBindingRetention } from './retention-user-knowledge.js';
import { projectArtifactRetentionPolicy } from './retention-execution-project.js';
import { Hash, Id, Count, Text, NullableHash, result } from './retention-execution-types.js';
import {
  edges,
  checkpointReferences,
  caseReferences,
  trialReceiptReferences,
  packReferences,
  reportReferences,
  gradeReferences,
  graderReferences,
  treatmentReferences,
} from './retention-execution-evaluation-references.js';
import * as S from './retention-execution-evaluation-schemas.js';

const Initial = z.strictObject({
  goal: Text.nullable(),
  criteria: z.array(z.strictObject({ id: Id, text: Text })).nullable(),
  workspace: NullableHash,
  project: NullableHash,
  environment: NullableHash,
  inputIdentityVersion: z.literal(2).optional(),
  objects: z
    .array(z.strictObject({ scopeId: Id.nullable(), kind: Text, label: Text, version: Hash }))
    .optional(),
  knowledge: z.array(KnowledgeBindingSchema).optional(),
  memories: z
    .array(z.strictObject({ scopeId: Id.nullable(), key: Text, version: Hash }))
    .optional(),
});
const ResourceFields = {
  pools: z.array(FrozenResourcePoolSchema),
  preferences: ResourcePreferencesSchema,
};
const Resources = z.union([
  z.strictObject(ResourceFields),
  z.strictObject({
    ...ResourceFields,
    version: z.literal(3),
    budgetUnit: z.enum(['fixture', 'microUSD', 'modelCalls']),
    budgetLimit: Count,
    execution: z.strictObject({
      environment: ExecutionEnvironmentSchema,
      environmentHash: NullableHash,
      perJob: z.strictObject({
        timeoutMs: Count,
        outputBytes: Count,
        archiveBytes: Count,
        workspaceBytes: Count,
        memoryBytes: Count,
        pids: Count,
        nanoCpus: Count,
      }),
      maxConcurrentJobs: Count,
      teamHardCeiling: z.strictObject({ memoryBytes: Count, nanoCpus: Count }),
      guaranteedResources: z.null(),
    }),
  }),
]);
const Calibration = z.strictObject({
  kind: z.literal('grader-calibration-v1'),
  rubricHash: Hash,
  cases: z.array(z.strictObject({ kind: Text, expected: Text, observed: Text })),
});
function initialReferences(raw: unknown) {
  const value = Initial.parse(raw);
  return result([
    ...edges(value.workspace, 'evaluation-workspace-identity', 'workspace'),
    ...edges(value.project, 'project-manifest', 'project'),
    ...(value.objects ?? []).flatMap((object, index) =>
      edges(object.version, 'opaque', `objects[${index}].version`),
    ),
    ...(value.memories ?? []).flatMap((memory, index) =>
      edges(memory.version, 'task-memory-version', `memories[${index}].version`),
    ),
    ...(value.knowledge ?? []).flatMap(
      (binding, index) => knowledgeBindingRetention(binding, `knowledge[${index}]`).edges,
    ),
  ]);
}
const rules: Record<string, (raw: unknown) => ReturnType<typeof result>> = {
  'memory-checkpoint': (raw) => checkpointReferences(S.Checkpoint.parse(raw)),
  'evaluation-pack': (raw) => packReferences(EvaluationPackSchema.parse(raw)),
  'evaluation-case': (raw) => caseReferences(EvaluationCaseSchema.parse(raw)),
  'evaluation-trial-receipt': (raw) => trialReceiptReferences(S.TrialReceipt.parse(raw)),
  'evaluation-report': (raw) => reportReferences(S.Report.parse(raw)),
  'evaluation-grade': (raw) => gradeReferences(S.Grade.parse(raw)),
  'evaluation-grader': (raw) => graderReferences(EvaluationGraderSchema.parse(raw)),
  'evaluation-build': (raw) => {
    S.Build.parse(raw);
    return result();
  },
  'evaluation-initial-state': initialReferences,
  'evaluation-resources': (raw) => {
    Resources.parse(raw);
    return result();
  },
  'evaluation-task-cards': (raw) => {
    z.array(EvaluationTaskCardSchema).parse(raw);
    return result();
  },
  'evaluation-slot': (raw) => {
    const value = S.SlotIdentity.parse(raw);
    return result(edges(value.policyHash, 'harness-policy', 'policyHash'));
  },
  'evaluation-allocation': (raw) => {
    const value = S.Allocation.parse(raw);
    return result([
      ...edges(value.packHash, 'evaluation-pack', 'packHash'),
      ...edges(value.policyHash, 'harness-policy', 'policyHash'),
    ]);
  },
  'evaluation-start-failure': (raw) => {
    S.StartFailure.parse(raw);
    return result();
  },
  'evaluation-attempt-input': (raw) => {
    const value = S.AttemptInput.parse(raw);
    return result([
      ...edges(value.policyHash, 'harness-policy', 'policyHash'),
      ...edges(value.receiptHash, 'opaque', 'receiptHash'),
      ...edges(value.outputHash, 'model-output', 'outputHash'),
    ]);
  },
  'evaluation-calibration': (raw) => {
    const value = Calibration.parse(raw);
    return result(edges(value.rubricHash, 'opaque', 'rubricHash'));
  },
  'evaluation-treatment': (raw) => {
    const value = S.TreatmentArtifact.parse(raw);
    return result([
      ...edges(value.checkpointHash, 'memory-checkpoint', 'checkpointHash'),
      ...treatmentReferences(value.treatment).edges,
    ]);
  },
  'evaluation-clone': (raw) => {
    const value = S.CloneArtifact.parse(raw);
    return result([
      ...edges(value.checkpointHash, 'memory-checkpoint', 'checkpointHash'),
      ...edges(value.policyHash, 'harness-policy', 'policyHash'),
      ...edges(value.treatmentHash, 'evaluation-treatment', 'treatmentHash'),
    ]);
  },
  'evaluation-blind-review': (raw) => {
    const value = S.BlindReview.parse(raw);
    return result([
      ...edges(value.receiptHash, 'evaluation-trial-receipt', 'receiptHash'),
      ...edges(value.rubricHash, 'opaque', 'rubricHash'),
      ...edges(value.calibrationHash, 'evaluation-calibration', 'calibrationHash'),
      ...edges(value.outputHash, 'model-output', 'outputHash'),
      ...value.evidenceHashes.flatMap((hash, index) =>
        edges(hash, 'opaque', `evidenceHashes[${index}]`),
      ),
    ]);
  },
  'evaluation-protocol': (raw) => {
    const legacy = z
      .strictObject({
        kind: z.literal('protocol-regression'),
        exitCode: z.number().int(),
        checks: z.array(Text),
      })
      .safeParse(raw);
    if (legacy.success) return result();
    const value = S.Protocol.parse(raw);
    return result([
      ...edges(value.buildHash, 'evaluation-build', 'buildHash'),
      ...value.checks.flatMap((check, index) =>
        edges(check.outputHash, 'opaque', `checks[${index}].outputHash`),
      ),
    ]);
  },
  'evaluation-evidence': (raw) => {
    const value = S.Evidence.parse(raw);
    return {
      ...result(),
      snapshots: value.records,
      historicalEvents: value.events.map(({ type, payload }) => ({ type, payload })),
    };
  },
  'evaluation-workspace-identity': (raw) => {
    // v2 initialState freezes a WorkspaceRevision; v3 freezes its project manifest.
    const revision = WorkspaceRevisionSchema.safeParse(raw);
    if (revision.success)
      return projectArtifactRetentionPolicy('workspace-revision', revision.data)!;
    const manifest = ProjectManifestSchema.parse(raw);
    return result(
      manifest.entries.flatMap((entry, index) =>
        edges(entry.artifactHash, 'opaque', `entries[${index}].artifactHash`),
      ),
    );
  },
};
export function evaluationCoreArtifactRetentionPolicy(format: string, raw: unknown) {
  return rules[format]?.(raw);
}
