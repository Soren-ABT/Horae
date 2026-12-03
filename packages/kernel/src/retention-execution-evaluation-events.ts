import { z } from 'zod';
import { Hash, Id, Text, result } from './retention-execution-types.js';
import { Trial, Outcome } from './retention-execution-evaluation-schemas.js';
import { edges } from './retention-execution-evaluation-references.js';

const Bound = Trial.omit({
  architecture: true,
  resourcesHash: true,
  initialStateHash: true,
  startedAt: true,
  startSequence: true,
  inputVersion: true,
  authorizationVersion: true,
  contractVersion: true,
  comparisonPredictionHash: true,
});
/** The complete five-event writer inventory, including the worker's host-error event. */
export function evaluationEventRetentionPolicy(type: string, raw: unknown) {
  if (type === 'EvaluationTrialBound') {
    const value = Bound.parse(raw);
    return result([
      ...edges(value.policyHash, 'harness-policy', 'policyHash'),
      ...edges(value.checkpointHash, 'memory-checkpoint', 'checkpointHash'),
      ...edges(value.treatmentHash, 'evaluation-treatment', 'treatmentHash'),
      ...edges(value.cloneHash, 'evaluation-clone', 'cloneHash'),
      ...edges(value.allocationHash, 'evaluation-allocation', 'allocationHash'),
    ]);
  }
  if (type === 'EvaluationAttemptRecorded') {
    const value = z
      .strictObject({
        experimentId: Id,
        attemptId: Id,
        caseId: Id,
        status: Outcome.shape.status,
        policyHash: Hash,
      })
      .parse(raw);
    return result(edges(value.policyHash, 'harness-policy', 'policyHash'));
  }
  if (type === 'EvaluationCandidateFrozen') {
    const value = z.strictObject({ experimentId: Id, candidateHash: Hash }).parse(raw);
    return result(edges(value.candidateHash, 'harness-policy', 'candidateHash'));
  }
  if (type === 'OfflineEvaluationImported') {
    const value = z
      .strictObject({
        sourceReportHash: Hash,
        reportHash: Hash,
        candidateHash: Hash,
        eligibleForDefault: z.boolean(),
        activated: z.literal(false),
      })
      .parse(raw);
    return result([
      ...edges(value.sourceReportHash, 'evaluation-report', 'sourceReportHash'),
      ...edges(value.reportHash, 'evaluation-report', 'reportHash'),
      ...edges(value.candidateHash, 'harness-policy', 'candidateHash'),
    ]);
  }
  if (type === 'EvaluationHostFailed') {
    z.strictObject({ trialId: Id, scopeId: Id.nullable(), code: Text, message: Text }).parse(raw);
    return result();
  }
  return undefined;
}
