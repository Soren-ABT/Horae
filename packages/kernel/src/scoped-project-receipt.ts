import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson, type Task, type ModelExecutionRecord } from '../../contracts/src/index.js';
import {
  ToolCapabilityManifestSchema,
  type UserToolRequest,
  type UserToolBudget,
} from '../../contracts/src/user-task.js';
import {
  ProjectSnapshotSummarySchema,
  ProjectToolCallSchema,
  ProjectToolResultSchema,
} from '../../contracts/src/project.js';
import type { ClusterScope, ClusterTurn } from '../../contracts/src/cluster.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { toolSchemaHash } from './tool-registry.js';
import { projectReadReceipt } from './project-read-protocol.js';
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

/** Synchronous immutable project reads use the same proof envelope as root reads. */
export function recordScopedProjectRead(
  store: Pick<Store, 'getRecord' | 'putRecord' | 'appendEvent'>,
  artifacts: Pick<ArtifactStore, 'put'>,
  task: Task,
  scope: ClusterScope,
  turn: ClusterTurn,
  id: string,
  proposalHash: string,
  rawCall: unknown,
  rawResult: unknown,
  budget: UserToolBudget,
) {
  const call = ProjectToolCallSchema.parse(rawCall),
    result = ProjectToolResultSchema.parse(rawResult);
  const grant = store.getRecord<{ snapshotId: string }>('user-project-grant', task.id)!;
  const snapshot = ProjectSnapshotSummarySchema.parse(
    store.getRecord('project-snapshot', grant.snapshotId),
  );
  const capability = ToolCapabilityManifestSchema.parse({
    version: 1,
    policyVersion: 'user-tools-v2',
    taskId: task.id,
    turnId: turn.id,
    inputVersion: task.inputVersion,
    contractVersion: task.contractVersion,
    authorizationVersion: task.authorizationVersion,
    snapshotId: snapshot.id,
    manifestHash: snapshot.manifestHash,
    workspaceId: null,
    revisionHash: null,
    knowledge: null,
    allowedTools: [call.name],
    schemaHash: toolSchemaHash([call.name]),
    remainingCalls: 1000 - budget.callsAllocated,
    remainingResultBytes: 32 * 1048576 - budget.resultBytesUsed - budget.resultBytesReserved,
    remainingScannedBytes: 512 * 1048576 - budget.scannedBytesUsed - budget.scannedBytesReserved,
  });
  const execution = store.getRecord<ModelExecutionRecord>('model-execution', turn.operationId);
  const attemptId = randomUUID(),
    resultArtifactHash = artifacts.put(canonicalJson(result)).hash,
    argsHash = hash(call);
  const receiptArtifactHash = artifacts.put(
    canonicalJson(
      projectReadReceipt(
        { requestId: id, attemptId, argsHash, summary: snapshot },
        resultArtifactHash,
      ),
    ),
  ).hash;
  const request: UserToolRequest = {
    ...(execution?.originRuntime ? { originRuntime: execution.originRuntime } : {}),
    ...(execution?.consumer ? { consumer: execution.consumer } : {}),
    id,
    batchIndex: turn.callIndex ?? 0,
    taskId: task.id,
    sourceTurnId: turn.id,
    sourceOperationId: turn.operationId,
    sourceProposalHash: proposalHash,
    inputVersion: task.inputVersion,
    contractVersion: task.contractVersion,
    authorizationVersion: task.authorizationVersion,
    snapshotId: snapshot.id,
    manifestHash: snapshot.manifestHash,
    capabilityManifestHash: artifacts.put(canonicalJson(capability)).hash,
    call,
    argsHash,
    state: result.status === 'OK' ? 'SUCCEEDED' : 'FAILED',
    reason: null,
    attemptId,
    attempt: 1,
    resultBytesReserved: 0,
    scannedBytesReserved: 0,
    resultArtifactHash,
    receiptArtifactHash,
    resultStatus: result.status,
    consumedByTurn: null,
  };
  store.putRecord('cluster-tool-scope', id, {
    scopeId: scope.id,
    scopeEpoch: scope.epoch,
    planId: scope.planId,
  });
  store.putRecord('user-tool-request', id, request);
  store.appendEvent({
    taskId: task.id,
    type: 'UserToolReleased',
    payload: { detail: { requestId: id, attemptId, scopeId: scope.id } },
  });
  store.appendEvent({
    taskId: task.id,
    type: 'UserToolResultRecorded',
    payload: {
      requestId: id,
      attemptId,
      resultArtifactHash,
      status: result.status,
      historical: false,
    },
  });
  return { requestId: id, receiptArtifactHash };
}
