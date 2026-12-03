import { z } from 'zod';
import { Hash, result } from './retention-execution-types.js';
import { evaluationCoreArtifactRetentionPolicy } from './retention-execution-evaluation-artifacts.js';
import { evaluationDiagnosticArtifactRetentionPolicy } from './retention-execution-evaluation-reports.js';
import {
  edges,
  checkpointReferences,
  trialReceiptReferences,
} from './retention-execution-evaluation-references.js';
import * as S from './retention-execution-evaluation-schemas.js';
import { evaluationRecordRetentionPolicy as recordPolicy } from './retention-execution-evaluation-records.js';
export {
  evaluationRecordRetentionPolicy,
  EVALUATION_RECORD_KINDS,
} from './retention-execution-evaluation-records.js';
export type { EvalArtifactFormat } from './retention-execution-evaluation-references.js';
export { evaluationEventRetentionPolicy } from './retention-execution-evaluation-events.js';

export function evaluationArtifactRetentionPolicy(format: string, raw: unknown) {
  return (
    evaluationCoreArtifactRetentionPolicy(format, raw) ??
    evaluationDiagnosticArtifactRetentionPolicy(format, raw)
  );
}

/** Exact evaluation return envelopes, never a generic {hash} guessing rule. */
export function evaluationReceiptValueRetentionPolicy(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (value.outcomeLevel === 'TASK_CONDITIONAL') {
    return recordPolicy('role-calibration', Hash.parse(value.version), raw);
  }
  if ('resourcesHash' in value && 'initialStateHash' in value && 'buildHash' in value) {
    const identity = z
      .strictObject({ resourcesHash: Hash, initialStateHash: Hash, buildHash: Hash })
      .parse(raw);
    return result([
      ...edges(identity.resourcesHash, 'evaluation-resources', 'resourcesHash'),
      ...edges(identity.initialStateHash, 'evaluation-initial-state', 'initialStateHash'),
      ...edges(identity.buildHash, 'evaluation-build', 'buildHash'),
    ]);
  }
  if ('allocation' in value && 'hash' in value) {
    const entry = z.strictObject({ hash: Hash, allocation: S.Allocation }).parse(raw);
    return result([
      ...edges(entry.hash, 'evaluation-allocation', 'hash'),
      ...evaluationArtifactRetentionPolicy('evaluation-allocation', entry.allocation)!.edges,
    ]);
  }
  if (value.kind === 'real-runtime-trial-v2' || value.kind === 'real-runtime-trial-v3') {
    if ('receiptHash' in value) {
      const receipt = S.TrialReceipt.extend({ receiptHash: Hash }).parse(raw),
        { receiptHash, ...body } = receipt;
      const child = trialReceiptReferences(body);
      return {
        ...child,
        edges: [...edges(receiptHash, 'evaluation-trial-receipt', 'receiptHash'), ...child.edges],
      };
    }
    return trialReceiptReferences(S.TrialReceipt.parse(raw));
  }
  if ('hash' in value && 'checkpoint' in value) {
    const entry = z.strictObject({ hash: Hash, checkpoint: S.Checkpoint }).parse(raw);
    return result([
      ...edges(entry.hash, 'memory-checkpoint', 'hash'),
      ...checkpointReferences(entry.checkpoint).edges,
    ]);
  }
  const field = 'record' in value ? 'record' : 'report' in value ? 'report' : null;
  if (!field || !('hash' in value)) return undefined;
  const body = value[field];
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const tag = (body as Record<string, unknown>).kind;
  const format =
    tag === 'executed-protocol-v1'
      ? 'evaluation-protocol'
      : tag === 'safety-pair-report-v1'
        ? 'evaluation-safety-report'
        : tag === 'intervention-report-v1'
          ? 'evaluation-intervention-report'
          : tag === 'research-candidate-assessment-v1'
            ? 'evaluation-research-assessment'
            : field === 'report' && 'outcomes' in body && 'packHash' in body
              ? 'evaluation-report'
              : null;
  if (!format) return undefined;
  const entry = z.strictObject({ hash: Hash, [field]: z.unknown() }).parse(raw);
  const child = evaluationArtifactRetentionPolicy(format, body)!;
  return { ...child, edges: [...edges(Hash.parse(entry.hash), format, 'hash'), ...child.edges] };
}
