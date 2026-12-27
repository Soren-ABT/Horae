import { isDeepStrictEqual } from 'node:util';
import {
  ModelRequestArtifactSchema,
  type ModelExecutionRecord,
} from '../../contracts/src/model-execution.js';
import type { UserTurnRecord } from '../../contracts/src/user-task.js';
import type { ArtifactStore } from '../../storage/src/index.js';

// Check the actual issued request only when the loop decision would suppress
// a tool. Comparing the two ledger pointers alone cannot establish which
// observations were in the request body. ArtifactStore verifies the digest.
export function intactRootRequest(
  artifacts: Pick<ArtifactStore, 'read'>,
  turn: UserTurnRecord,
  execution: ModelExecutionRecord,
) {
  if (
    !turn.requestArtifactHash ||
    execution.operationId !== turn.operationId ||
    execution.turnId !== turn.id ||
    execution.turnKey !== turn.turnKey ||
    execution.taskId !== turn.taskId ||
    execution.inputVersion !== turn.inputVersion ||
    execution.contractVersion !== turn.contractVersion ||
    execution.contextArtifactHash !== turn.contextArtifactHash ||
    execution.requestArtifactHash !== turn.requestArtifactHash ||
    (execution.consumer &&
      (execution.consumer.taskId !== turn.taskId ||
        execution.consumer.runId !== turn.runId ||
        execution.consumer.scopeId ||
        execution.consumer.workUnitId))
  )
    return false;
  try {
    const issued = ModelRequestArtifactSchema.parse(
      JSON.parse(artifacts.read(turn.requestArtifactHash).toString('utf8')),
    );
    return (
      issued.kind === 'model-text-request' &&
      issued.taskId === turn.taskId &&
      issued.turnId === turn.id &&
      issued.logicalTurnId === turn.turnKey &&
      issued.inputVersion === turn.inputVersion &&
      issued.contractVersion === turn.contractVersion &&
      issued.contextArtifactHash === turn.contextArtifactHash &&
      issued.nativeSessionId === execution.nativeSessionId &&
      issued.connectionId === execution.binding.connectionId &&
      issued.connectionRevision === execution.binding.connectionRevision &&
      issued.priceProfileHash === execution.priceProfileHash &&
      issued.request.maxOutputTokens === execution.maxOutputTokens &&
      isDeepStrictEqual(issued.request, execution.request)
    );
  } catch {
    return false;
  }
}
