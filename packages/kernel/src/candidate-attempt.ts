import { createHash } from 'node:crypto';
import {
  canonicalJson,
  type Task,
  type ModelExecutionRecord,
  type Operation,
} from '../../contracts/src/index.js';
import type { CandidateAttempt } from '../../contracts/src/candidates.js';
import type { ClusterScope, ClusterTurn } from '../../contracts/src/cluster.js';
import type { UserTaskState } from '../../contracts/src/user-task.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { HarnessPolicyAuthority } from './harness-policy.js';

/** Capture at admission, never reconstruct historical conditions from a live scope. */
export function freezeCandidateAttempt(
  store: Store,
  artifacts: ArtifactStore,
  task: Task,
  execution: ModelExecutionRecord,
): void {
  if (execution.contextJobId || execution.consumer?.workUnitId) return;
  const turn = store.getRecord<ClusterTurn>('cluster-operation', execution.operationId);
  const scopeId = execution.consumer?.scopeId ?? turn?.scopeId ?? null;
  const scope = scopeId ? store.getRecord<ClusterScope>('cluster-scope', scopeId) : null;
  const runId =
    execution.consumer?.runId ??
    store.getRecord<UserTaskState>('user-state', task.id)?.runId ??
    null;
  const generation = execution.originRuntime?.generation ?? 0;
  const scopeEpoch = scope?.epoch ?? task.ownerEpoch;
  const bindingHash = artifacts.put(canonicalJson(execution.binding)).hash;
  const previousCandidate =
    store
      .recordsForTask<import('../../contracts/src/candidates.js').CandidateVersion>(
        'candidate-version',
        task.id,
      )
      .filter((c) => c.scopeId === scopeId)
      .at(-1)?.id ?? null;
  const id =
    'attempt-' +
    createHash('sha256')
      .update(
        canonicalJson([
          task.id,
          runId,
          scopeId,
          scopeEpoch,
          generation,
          bindingHash,
          previousCandidate,
        ]),
      )
      .digest('hex')
      .slice(0, 48);
  const old = store.getRecord<{ artifactHash: string }>('candidate-attempt', id);
  if (old) {
    execution.attemptHash = old.artifactHash;
    return;
  }
  const operations = store
    .recordsForTask<Operation>('operation', task.id)
    .filter((o) => o.id !== execution.operationId);
  const consumed = operations.reduce(
    (n, o) =>
      n +
      (o.actualCost ?? (['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status) ? o.reserve : 0)),
    0,
  );
  const attempt: CandidateAttempt = {
    id,
    taskId: task.id,
    runId,
    scopeId,
    scopeEpoch,
    generation,
    inputVersion: task.inputVersion,
    contractVersion: task.contractVersion,
    authorizationVersion: task.authorizationVersion,
    startWorkspaceRevisionHash:
      scope?.workspaceRevisionHash ??
      store.getRecord<{ revisionHash: string }>('user-workspace', task.id)?.revisionHash ??
      null,
    modelBindingHash: bindingHash,
    policyHash: new HarnessPolicyAuthority(store, artifacts).current(task.id).hash,
    taskBudgetLimit: task.budgetLimit,
    scopeBudgetLimit: scope?.budgetMicroUsd ?? null,
    availableBudgetAtStart: Math.max(0, task.budgetLimit - consumed),
    firstOperationId: execution.operationId,
    contextArtifactHash: execution.contextArtifactHash ?? null,
  };
  const artifactHash = artifacts.put(canonicalJson(attempt)).hash;
  store.putRecord('candidate-attempt', id, { ...attempt, artifactHash });
  execution.attemptHash = artifactHash;
}
