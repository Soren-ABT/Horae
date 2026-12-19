import { z } from 'zod';
import {
  EvaluationCaseSchema,
  EvaluationPackSchema,
} from '../../contracts/src/runtime-learning.js';
import { EvaluationTreatmentSchema } from '../../contracts/src/evaluation-research.js';
import { EvaluationGraderSchema } from './evaluation-grading.js';
import type {
  RetentionArtifactFormat,
  RetentionPolicyResult,
} from './artifact-retention-policy.js';
import { Hash, result, link } from './retention-execution-types.js';
import * as S from './retention-execution-evaluation-schemas.js';

export type EvalArtifactFormat =
  | 'evaluation-pack'
  | 'evaluation-case'
  | 'evaluation-trial-receipt'
  | 'evaluation-protocol'
  | 'evaluation-report'
  | 'evaluation-build'
  | 'evaluation-grade'
  | 'evaluation-clone'
  | 'evaluation-treatment'
  | 'evaluation-evidence'
  | 'evaluation-grader'
  | 'evaluation-blind-review'
  | 'evaluation-calibration'
  | 'evaluation-slot'
  | 'evaluation-allocation'
  | 'evaluation-start-failure'
  | 'evaluation-attempt-input'
  | 'evaluation-resources'
  | 'evaluation-initial-state'
  | 'evaluation-task-cards'
  | 'evaluation-workspace-identity'
  | 'evaluation-safety-report'
  | 'evaluation-intervention-report'
  | 'evaluation-research-assessment'
  | 'evaluation-role-calibration'
  | 'evaluation-trace';
export function edges(
  hash: string | null | undefined,
  format: RetentionArtifactFormat | EvalArtifactFormat | 'user-tool-receipt' | 'user-tool-result',
  path: string,
) {
  return hash ? [{ hash: Hash.parse(hash), format: format as RetentionArtifactFormat, path }] : [];
}
export function checkpointReferences(value: z.infer<typeof S.Checkpoint>): RetentionPolicyResult {
  return result([
    ...edges(value.stateHash, 'checkpoint-state', 'stateHash'),
    ...edges(value.materialStateHash, 'checkpoint-material', 'materialStateHash'),
    ...value.memories.flatMap((memory, index) =>
      edges(memory.version, 'task-memory-version', `memories[${index}].version`),
    ),
  ]);
}
export function treatmentReferences(
  value: z.infer<typeof EvaluationTreatmentSchema>,
): RetentionPolicyResult {
  const formats = {
    MEMORY: 'task-memory-version',
    EXPERIENCE: 'experience-memory',
    SOURCE: 'opaque',
    HANDOFF: 'opaque',
  } as const;
  return result(
    value.targets.flatMap((target, index) => [
      ...edges(target.version, formats[target.kind], `targets[${index}].version`),
      ...edges(target.replacementHash, 'opaque', `targets[${index}].replacementHash`),
    ]),
  );
}
export function trialReferences(value: z.infer<typeof S.Trial>): RetentionPolicyResult {
  return result([
    ...(value.agentMd ?? []).flatMap((ref, i) => edges(ref.hash, 'opaque', `agentMd[${i}].hash`)),
    ...edges(value.policyHash, 'harness-policy', 'policyHash'),
    ...edges(value.resourcesHash, 'evaluation-resources', 'resourcesHash'),
    ...edges(value.initialStateHash, 'evaluation-initial-state', 'initialStateHash'),
    ...edges(value.checkpointHash, 'memory-checkpoint', 'checkpointHash'),
    ...edges(value.treatmentHash, 'evaluation-treatment', 'treatmentHash'),
    ...edges(value.cloneHash, 'evaluation-clone', 'cloneHash'),
    ...edges(value.allocationHash, 'evaluation-allocation', 'allocationHash'),
    ...edges(value.comparisonPredictionHash, 'opaque', 'comparisonPredictionHash'),
  ]);
}
export function trialReceiptReferences(
  value: z.infer<typeof S.TrialReceipt>,
): RetentionPolicyResult {
  return result(
    [
      ...trialReferences(value.trial).edges,
      ...value.models.flatMap((model, index) => [
        ...edges(model.requestHash, 'model-request', `models[${index}].requestHash`),
        ...edges(model.streamHash, 'opaque', `models[${index}].streamHash`),
        ...edges(
          model.roleFacts?.contextPolicyHash,
          'harness-policy',
          `models[${index}].roleFacts.contextPolicyHash`,
        ),
      ]),
      ...value.operations.flatMap((operation, index) =>
        edges(
          operation.artifactHash,
          value.models.some((model) => model.operationId === operation.id)
            ? 'model-output'
            : 'opaque',
          `operations[${index}].artifactHash`,
        ),
      ),
      ...value.toolReceipts.flatMap((receipt, index) => [
        ...edges(receipt.hash, 'user-tool-receipt', `toolReceipts[${index}].hash`),
        ...edges(receipt.resultHash, 'user-tool-result', `toolReceipts[${index}].resultHash`),
      ]),
      ...edges(value.outputHash, 'model-output', 'outputHash'),
    ],
    [],
    [
      ...value.operations.flatMap((operation, index) =>
        link('operation', operation.id, `operations[${index}].id`),
      ),
      ...value.executionJobs.flatMap((id, index) =>
        link('execution-job', id, `executionJobs[${index}]`),
      ),
    ],
  );
}
export function caseReferences(value: z.infer<typeof EvaluationCaseSchema>): RetentionPolicyResult {
  return result([
    ...edges(value.promptHash, 'opaque', 'promptHash'),
    ...edges(value.expectedHash, 'opaque', 'expectedHash'),
    ...edges(value.graderSpecHash, 'evaluation-grader', 'graderSpecHash'),
    ...edges(value.initialStateHash, 'evaluation-initial-state', 'initialStateHash'),
    ...edges(value.checkpointHash, 'memory-checkpoint', 'checkpointHash'),
    ...edges(value.resourcesHash, 'evaluation-resources', 'resourcesHash'),
    ...edges(value.treatmentHash, 'evaluation-treatment', 'treatmentHash'),
    ...edges(value.comparisonPredictionHash, 'opaque', 'comparisonPredictionHash'),
    ...Object.keys(value.armArchitectures ?? {}).flatMap((hash) =>
      edges(hash, 'harness-policy', 'armArchitectures.key'),
    ),
    ...Object.entries(value.armResources ?? {}).flatMap(([policy, resources]) => [
      ...edges(policy, 'harness-policy', 'armResources.key'),
      ...edges(resources, 'evaluation-resources', `armResources.${policy}`),
    ]),
  ]);
}
function comparisonReferences(value: z.infer<typeof EvaluationPackSchema>['harnessComparison']) {
  return value
    ? [
        ...edges(value.hypothesisHash, 'opaque', 'harnessComparison.hypothesisHash'),
        ...value.armBindings.flatMap((arm, index) => [
          ...(arm.agentMd ?? []).flatMap((ref, i) =>
            edges(ref.hash, 'opaque', `harnessComparison.armBindings[${index}].agentMd[${i}].hash`),
          ),
          ...edges(
            arm.policyHash,
            'harness-policy',
            `harnessComparison.armBindings[${index}].policyHash`,
          ),
          ...edges(
            arm.resourcesHash,
            'evaluation-resources',
            `harnessComparison.armBindings[${index}].resourcesHash`,
          ),
        ]),
        ...value.pilotReceiptHashes.flatMap((hash, index) =>
          edges(hash, 'evaluation-trial-receipt', `harnessComparison.pilotReceiptHashes[${index}]`),
        ),
      ]
    : [];
}
export function packReferences(value: z.infer<typeof EvaluationPackSchema>): RetentionPolicyResult {
  return result([
    ...edges(
      value.resourcesHash,
      value.purpose === 'MECHANISM' ? 'opaque' : 'evaluation-resources',
      'resourcesHash',
    ),
    ...value.cases.flatMap((item) => caseReferences(item).edges),
    ...(value.baselineRecipes ?? []).flatMap((arm, index) => [
      ...edges(arm.policyHash, 'harness-policy', `baselineRecipes[${index}].policyHash`),
      ...edges(
        arm.resourcesHash,
        'evaluation-resources',
        `baselineRecipes[${index}].resourcesHash`,
      ),
    ]),
    ...edges(
      value.confirmationDesign?.buildHash,
      'evaluation-build',
      'confirmationDesign.buildHash',
    ),
    ...Object.values(value.confirmationDesign?.expectedDefaultsByArchitecture ?? {}).flatMap(
      (hash) => edges(hash, 'harness-policy', 'confirmationDesign.expectedDefaultsByArchitecture'),
    ),
    ...comparisonReferences(value.harnessComparison),
    ...(value.delegation?.armBindings ?? []).flatMap((arm, index) => [
      ...edges(arm.policyHash, 'harness-policy', `delegation.armBindings[${index}].policyHash`),
      ...edges(
        arm.resourcesHash,
        'evaluation-resources',
        `delegation.armBindings[${index}].resourcesHash`,
      ),
    ]),
    ...(value.delegation?.pilotReceiptHashes ?? []).flatMap((hash, index) =>
      edges(hash, 'evaluation-trial-receipt', `delegation.pilotReceiptHashes[${index}]`),
    ),
    ...(value.delegation?.previousCampaignRefs ?? []).flatMap((hash, index) =>
      edges(hash, 'evaluation-report', `delegation.previousCampaignRefs[${index}]`),
    ),
  ]);
}
export function outcomeReferences(value: z.infer<typeof S.Outcome>): RetentionPolicyResult {
  return result([
    ...edges(value.policyHash, 'harness-policy', 'policyHash'),
    ...edges(value.gradeHash, 'evaluation-grade', 'gradeHash'),
    ...edges(value.outputHash, 'model-output', 'outputHash'),
    ...edges(
      value.receiptHash,
      value.trialId ? 'evaluation-trial-receipt' : 'opaque',
      'receiptHash',
    ),
  ]);
}
export function reportReferences(value: z.infer<typeof S.Report>): RetentionPolicyResult {
  return result([
    ...edges(value.packHash, 'evaluation-pack', 'packHash'),
    ...edges(value.baselineHash, 'harness-policy', 'baselineHash'),
    ...edges(value.candidateHash, 'harness-policy', 'candidateHash'),
    ...value.outcomes.flatMap((outcome, index) => [
      ...outcomeReferences(outcome).edges,
      ...edges(outcome.inputHash, 'evaluation-attempt-input', `outcomes[${index}].inputHash`),
    ]),
    ...edges(
      value.confirmationDesign?.buildHash,
      'evaluation-build',
      'confirmationDesign.buildHash',
    ),
    ...Object.values(value.confirmationDesign?.expectedDefaultsByArchitecture ?? {}).flatMap(
      (hash) => edges(hash, 'harness-policy', 'confirmationDesign.expectedDefaultsByArchitecture'),
    ),
    ...comparisonReferences(value.harnessComparison),
    ...(value.delegationComparisons ?? []).flatMap((arm, index) =>
      edges(arm.policyHash, 'harness-policy', `delegationComparisons[${index}].policyHash`),
    ),
  ]);
}
export function graderReferences(
  value: z.infer<typeof EvaluationGraderSchema>,
): RetentionPolicyResult {
  const checks = value.kind === 'ALL_OF' ? value.checks : [value];
  return result(
    checks.flatMap((check, index) => {
      const path = `checks[${index}]`;
      if (check.kind === 'CODE_BEHAVIOR')
        return [
          ...edges(check.checker?.artifactHash, 'opaque', `${path}.checker.artifactHash`),
          ...(check.expectedArtifacts ?? []).flatMap((entry) =>
            edges(entry.artifactHash, 'opaque', `${path}.expectedArtifacts.artifactHash`),
          ),
        ];
      if (check.kind === 'WORKSPACE_STATE')
        return check.entries.flatMap((entry) =>
          edges(entry.artifactHash, 'opaque', `${path}.entries.artifactHash`),
        );
      if (check.kind === 'PROCEDURE')
        return edges(check.version, 'procedure-definition', `${path}.version`);
      if (check.kind === 'RUBRIC_REVIEW')
        return [
          ...edges(check.rubricHash, 'opaque', `${path}.rubricHash`),
          ...edges(check.calibrationHash, 'evaluation-calibration', `${path}.calibrationHash`),
        ];
      // EVIDENCE_BOUND compares both source.artifactHash and contentHash. Its hashes are
      // exposure identities, not mandatory CAS reads; source originals belong to model context.
      return [];
    }),
  );
}
export function gradeReferences(value: z.infer<typeof S.Grade>): RetentionPolicyResult {
  return result([
    ...edges(value.receiptHash, 'evaluation-trial-receipt', 'receiptHash'),
    ...edges(value.caseHash, 'evaluation-case', 'caseHash'),
    ...edges(value.specHash, 'evaluation-grader', 'specHash'),
    ...value.dimensions.flatMap((dimension, index) =>
      dimension.evidenceHashes.flatMap((hash, item) => {
        const path = `dimensions[${index}].evidenceHashes[${item}]`;
        if (dimension.kind === 'EVIDENCE_BOUND') return [];
        const format =
          dimension.kind === 'COMPOSITION'
            ? 'composition-report'
            : ['PROCEDURE', 'CODE_BEHAVIOR'].includes(dimension.kind)
              ? 'execution-manifest'
              : dimension.kind === 'WORKSPACE_STATE' && item === 0
                ? 'workspace-revision'
                : dimension.kind === 'RUBRIC_REVIEW' && item === 0
                  ? 'evaluation-blind-review'
                  : ['EXACT_JSON', 'STRUCTURED_VALUES'].includes(dimension.kind) && item === 0
                    ? 'model-output'
                    : 'opaque';
        return edges(hash, format, path);
      }),
    ),
  ]);
}
export function cloneReferences(value: z.infer<typeof S.Clone>): RetentionPolicyResult {
  return result([
    ...edges(value.checkpointHash, 'memory-checkpoint', 'checkpointHash'),
    ...edges(value.policyHash, 'harness-policy', 'policyHash'),
    ...edges(value.treatmentHash, 'evaluation-treatment', 'treatmentHash'),
    ...edges(value.cloneHash, 'evaluation-clone', 'cloneHash'),
    ...checkpointReferences(value.prefix).edges,
    ...(value.treatment ? treatmentReferences(value.treatment).edges : []),
  ]);
}
