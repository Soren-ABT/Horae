import { z } from 'zod';
import { Hash, Id, Text, result } from './retention-execution-types.js';
import type { RetentionPolicyResult } from './artifact-retention-policy.js';
import { EvaluationPackSchema } from '../../contracts/src/runtime-learning.js';
import {
  checkpointReferences,
  cloneReferences,
  trialReferences,
  trialReceiptReferences,
  reportReferences,
  gradeReferences,
  outcomeReferences,
  packReferences,
  edges,
} from './retention-execution-evaluation-references.js';
import { evaluationDiagnosticArtifactRetentionPolicy } from './retention-execution-evaluation-reports.js';
import { evaluationCoreArtifactRetentionPolicy } from './retention-execution-evaluation-artifacts.js';
import * as S from './retention-execution-evaluation-schemas.js';

type Rule = (id: string, raw: unknown) => RetentionPolicyResult;
function rule<T>(
  schema: z.ZodType<T>,
  references: (value: T) => RetentionPolicyResult,
  format?: Parameters<typeof edges>[1],
): Rule {
  return (id, raw) => {
    const value = schema.parse(raw),
      child = references(value);
    return { ...child, edges: [...(format ? edges(id, format, 'record.id') : []), ...child.edges] };
  };
}
const HashRef = z.strictObject({ hash: Hash });
const hashRule = (format: Parameters<typeof edges>[1]) =>
  rule(HashRef, (value) => result(edges(value.hash, format, 'hash')));
const Suite = z.strictObject({
  experimentId: Id,
  packHash: Hash,
  baselineHash: Hash,
  candidateHashes: z.array(Hash),
  pack: EvaluationPackSchema,
  tasks: z.array(
    z.strictObject({
      taskId: Id,
      runId: Id,
      caseId: Id,
      policyHash: Hash,
      recipe: Text,
      cardId: Id,
      split: Text,
      architecture: S.Architecture,
    }),
  ),
});
const rules: Record<string, Rule> = {
  'memory-evaluation-checkpoint': rule(S.Checkpoint, checkpointReferences, 'memory-checkpoint'),
  'memory-evaluation-clone': rule(S.Clone, cloneReferences),
  'evaluation-trial': rule(S.Trial, trialReferences),
  'evaluation-trial-receipt': rule(
    S.TrialReceipt,
    trialReceiptReferences,
    'evaluation-trial-receipt',
  ),
  'evaluation-trial-terminal': rule(S.Terminal, (value) =>
    result(edges(value.outputHash, 'model-output', 'outputHash')),
  ),
  'evaluation-trial-closed': rule(S.Terminal, (value) =>
    result(edges(value.outputHash, 'model-output', 'outputHash')),
  ),
  'evaluation-trial-settled': rule(z.strictObject({ receiptHash: Hash }), (value) =>
    result(edges(value.receiptHash, 'evaluation-trial-receipt', 'receiptHash')),
  ),
  'evaluation-trial-progress': rule(z.strictObject({ receiptHash: Hash }), (value) =>
    result(edges(value.receiptHash, 'evaluation-trial-receipt', 'receiptHash')),
  ),
  'evaluation-trial-evidence': hashRule('evaluation-evidence'),
  'evaluation-result': hashRule('evaluation-report'),
  'evaluation-suite-cards': hashRule('evaluation-task-cards'),
  'evaluation-grade-index': hashRule('evaluation-grade'),
  'evaluation-grade': rule(S.Grade, gradeReferences, 'evaluation-grade'),
  'evaluation-report': rule(S.Report, reportReferences, 'evaluation-report'),
  'evaluation-protocol': (id, raw) => ({
    ...evaluationCoreArtifactRetentionPolicy('evaluation-protocol', raw)!,
    edges: [
      ...edges(id, 'evaluation-protocol', 'record.id'),
      ...evaluationCoreArtifactRetentionPolicy('evaluation-protocol', raw)!.edges,
    ],
  }),
  'evaluation-blind-review': rule(S.BlindReview.extend({ hash: Hash }), (value) => {
    const { hash, ...body } = value;
    return result([
      ...edges(hash, 'evaluation-blind-review', 'hash'),
      ...evaluationCoreArtifactRetentionPolicy('evaluation-blind-review', body)!.edges,
    ]);
  }),
  'evaluation-slot': rule(S.Slot, (value) =>
    result([
      ...edges(value.hash, 'evaluation-slot', 'hash'),
      ...edges(value.policyHash, 'harness-policy', 'policyHash'),
      ...edges(value.failureHash, 'evaluation-start-failure', 'failureHash'),
      ...edges(value.allocationHash, 'evaluation-allocation', 'allocationHash'),
    ]),
  ),
  'evaluation-attempt': rule(S.Outcome.extend({ experimentId: Id, inputHash: Hash }), (value) =>
    result([
      ...outcomeReferences(value).edges,
      ...edges(value.inputHash, 'evaluation-attempt-input', 'inputHash'),
    ]),
  ),
  'runtime-experiment': rule(S.Experiment, (value) =>
    result([
      ...edges(value.packHash, 'evaluation-pack', 'packHash'),
      ...edges(value.baselineHash, 'harness-policy', 'baselineHash'),
      ...value.candidateHashes.flatMap((hash, index) =>
        edges(hash, 'harness-policy', `candidateHashes[${index}]`),
      ),
      ...edges(value.selectedHash, 'harness-policy', 'selectedHash'),
      ...edges(value.protocolHash, 'evaluation-protocol', 'protocolHash'),
    ]),
  ),
  'evaluation-suite': rule(Suite, (value) =>
    result([
      ...edges(value.packHash, 'evaluation-pack', 'packHash'),
      ...edges(value.baselineHash, 'harness-policy', 'baselineHash'),
      ...value.candidateHashes.flatMap((hash, index) =>
        edges(hash, 'harness-policy', `candidateHashes[${index}]`),
      ),
      ...value.tasks.flatMap((task, index) =>
        edges(task.policyHash, 'harness-policy', `tasks[${index}].policyHash`),
      ),
      ...packReferences(value.pack).edges,
    ]),
  ),
  'evaluation-report-evidence': rule(
    z.strictObject({
      hash: Hash,
      sourceReportHash: Hash,
      trialId: Id.optional(),
      taskIds: z.array(Id).optional(),
    }),
    (value) =>
      result([
        ...edges(value.hash, 'evaluation-evidence', 'hash'),
        ...edges(value.sourceReportHash, 'evaluation-report', 'sourceReportHash'),
      ]),
  ),
  'evaluation-offline-import': rule(
    z.strictObject({
      sourceReportHash: Hash,
      reportHash: Hash,
      candidateHash: Hash,
      eligibleForDefault: z.boolean(),
    }),
    (value) =>
      result([
        ...edges(value.sourceReportHash, 'evaluation-report', 'sourceReportHash'),
        ...edges(value.reportHash, 'evaluation-report', 'reportHash'),
        ...edges(value.candidateHash, 'harness-policy', 'candidateHash'),
      ]),
  ),
};
export const EVALUATION_RECORD_KINDS = [
  ...Object.keys(rules),
  'evaluation-import-grade',
  'evaluation-safety-report',
  'evaluation-intervention-report',
  'evaluation-research-assessment',
  'role-calibration',
];
export function evaluationRecordRetentionPolicy(
  kind: string,
  id: string,
  raw: unknown,
): RetentionPolicyResult | undefined {
  const matched = rules[kind];
  if (matched) return matched(id, raw);
  if (kind === 'evaluation-import-grade') {
    const value = z
      .strictObject({
        passed: z.boolean(),
        caseHash: Hash.optional(),
        receiptHash: Hash.optional(),
        checkpointHash: Hash.nullable().optional(),
        sourceDirectory: Text.optional(),
      })
      .parse(raw);
    const key = id.split(':');
    if (key.length !== 2) throw new Error('INVALID_EVALUATION_IMPORT_GRADE_ID');
    return result([
      ...edges(Hash.parse(key[0]), 'evaluation-trial-receipt', 'record.id.receipt'),
      ...edges(Hash.parse(key[1]), 'evaluation-case', 'record.id.case'),
      ...edges(value.caseHash, 'evaluation-case', 'caseHash'),
      ...edges(value.receiptHash, 'evaluation-trial-receipt', 'receiptHash'),
      ...edges(value.checkpointHash, 'memory-checkpoint', 'checkpointHash'),
    ]);
  }
  const format = kind === 'role-calibration' ? 'evaluation-role-calibration' : kind;
  if (
    [
      'evaluation-safety-report',
      'evaluation-intervention-report',
      'evaluation-research-assessment',
      'evaluation-role-calibration',
    ].includes(format)
  ) {
    const value = kind === 'role-calibration' ? z.record(z.string(), z.unknown()).parse(raw) : raw;
    const body =
      kind === 'role-calibration'
        ? Object.fromEntries(
            Object.entries(value as Record<string, unknown>).filter(([key]) => key !== 'version'),
          )
        : value;
    if (kind === 'role-calibration') {
      const version = Hash.parse((value as Record<string, unknown>).version);
      if (version !== id) throw new Error('INVALID_ROLE_CALIBRATION_VERSION');
    }
    const child = evaluationDiagnosticArtifactRetentionPolicy(format, body)!;
    return {
      ...child,
      edges: [...edges(id, format as Parameters<typeof edges>[1], 'record.id'), ...child.edges],
    };
  }
  return undefined;
}
