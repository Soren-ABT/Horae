import { claimLocalExecution, scopeExecutionKey } from './runtime-liveness.js';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';
import type {
  ClusterNextResult,
  ClusterScope,
  ClusterTurn,
  UserClusterView,
  UserClusterActionInputSchema,
} from '../../contracts/src/cluster.js';
import type { z } from 'zod';
import type { UserTaskView, UserToolNextResult } from '../../contracts/src/user-task.js';
import { KernelClient } from './index.js';
import { executePreparedModelTurn, type ModelExecutionOptions } from './model-runner.js';
import { runExecutionJob, type ExecutionRunnerOptions } from './execution-runner.js';
import { runContextManagement } from './context-manager-runner.js';
import { executeReleasedKnowledgeTool } from './knowledge-runner.js';
import type { ProjectExecutionOptions } from './project-runner.js';

export type ClusterScopeRunOptions = ModelExecutionOptions &
  ExecutionRunnerOptions & {
    changed?: () => void;
  } & ProjectExecutionOptions;

/** Waiting for a queued read can make progress; an already released/uncertain read cannot. */
export function clusterScopeRunnable(scope: ClusterScope): boolean {
  return (
    ['READY', 'RUNNING'].includes(scope.state) ||
    (scope.state === 'WAITING' &&
      !!(
        scope.pendingJobId ||
        (scope.pendingContextJobId && scope.contextManagementRunnable !== false) ||
        scope.waiting ||
        (scope.pendingToolRequestId && scope.knowledgeToolRunnable === true)
      ))
  );
}

const active = new WeakMap<KernelClient, Map<string, Promise<void>>>();

/** A runtime failure pauses a scope. It never manufactures a successful result or retries a release. */
async function pauseFailedScope(
  client: KernelClient,
  taskId: string,
  planId: string,
  scopeId: string,
  scopeEpoch: number,
  reason: string,
): Promise<void> {
  const current = await client.request<UserClusterView>('control.userCluster', { taskId });
  const scope = current.scopes.find((item) => item.id === scopeId);
  if (!current.plan || current.plan.id !== planId || scope?.epoch !== scopeEpoch) return;
  if (!['READY', 'RUNNING', 'WAITING'].includes(scope.state)) return;
  const view = await client.view(taskId);
  const input: z.infer<typeof UserClusterActionInputSchema> = {
    id: randomUUID(),
    taskId,
    planId,
    ownerEpoch: view.task.ownerEpoch,
    scopeId: 'root',
    scopeEpoch: current.plan.revision,
    action: { kind: 'interrupt', target: scopeId, reason },
  };
  await client.request('control.userClusterAction', {
    id: randomUUID(),
    hash: createHash('sha256')
      .update(canonicalJson({ method: 'runtime.clusterPause', input }))
      .digest('hex'),
    input,
  });
}

/** Execute actor-issued work on the root ledger. This function cannot create scopes or grant turns. */
export function runClusterScope(
  client: KernelClient,
  dataDir: string,
  taskId: string,
  planId: string,
  scopeId: string,
  scopeEpoch: number,
  input: ClusterScopeRunOptions,
): Promise<void> {
  let scopes = active.get(client);
  if (!scopes) {
    scopes = new Map();
    active.set(client, scopes);
  }
  const key = scopeExecutionKey(taskId, planId, scopeId, scopeEpoch);
  const existing = scopes.get(key);
  if (existing) return existing;
  const options = Object.freeze({ ...input, cancelTaskOnAbort: false });
  let issuedTurn: ClusterTurn | null = null;
  const releaseLiveness = claimLocalExecution(client, key);
  const work = (async () => {
    try {
      for (;;) {
        if (options.signal?.aborted) return;
        const current = await client.request<UserClusterView>('control.userCluster', { taskId });
        const scope: ClusterScope | undefined = current.scopes.find((item) => item.id === scopeId);
        if (
          current.plan?.id !== planId ||
          current.plan.state !== 'ACTIVE' ||
          !scope ||
          scope.epoch !== scopeEpoch ||
          !clusterScopeRunnable(scope)
        )
          return;
        const root = await client.view(taskId);
        if (['CANCELLED', 'ACCEPTED'].includes(root.task.status)) return;
        const next = await client.request<ClusterNextResult>('cluster.next', {
          id: randomUUID(),
          taskId,
          planId,
          scopeId,
          scopeEpoch,
          ownerEpoch: root.task.ownerEpoch,
        });
        issuedTurn = next.turn;
        if (options.signal?.aborted) return;
        if (['CLUSTER_PAUSED', 'RUN_PAUSED', 'STALE_SCOPE'].includes(next.reason ?? '')) return;
        if (next.contextJobId) {
          const ready = await runContextManagement(
            client,
            dataDir,
            taskId,
            next.contextJobId,
            options,
          );
          options.changed?.();
          if (!ready) return;
          continue;
        }
        if (next.execution) {
          await executePreparedModelTurn(client, dataDir, next.execution, {
            ...options,
            expectedInputVersion: next.execution.inputVersion,
            expectedContractVersion: next.execution.contractVersion,
          });
          // Native evidence settlement and semantic candidate adoption are separate facts.
          await client.request('cluster.observe', {
            taskId,
            operationId: next.execution.operationId,
          });
          options.changed?.();
          continue;
        }
        if (next.executionJobId) {
          await runExecutionJob(client, dataDir, taskId, next.executionJobId, options);
          options.changed?.();
          continue;
        }
        if (next.knowledgeToolRequestId) {
          const tool = await client.request<UserToolNextResult>('user.toolNext', {
            id: randomUUID(),
            taskId,
            ownerEpoch: root.task.ownerEpoch,
            scope: { planId, scopeId, scopeEpoch, requestId: next.knowledgeToolRequestId },
          });
          if (!tool.released) return;
          if (
            !tool.request ||
            tool.request.id !== next.knowledgeToolRequestId ||
            !tool.descriptor ||
            !('knowledge' in tool.descriptor)
          )
            throw new Error('CLUSTER_KNOWLEDGE_RELEASE_MISMATCH');
          await executeReleasedKnowledgeTool(client, dataDir, tool, options);
          options.changed?.();
          continue;
        }
        if (next.reason === 'TOOL_APPLIED') {
          options.changed?.();
          continue;
        }
        // The actor owns dependencies, limits and mailbox wakeups. Do not busy-spin or infer quota.
        return;
      }
    } catch (error) {
      if (options.signal?.aborted) return;
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (code === 'STALE_SCOPE' && issuedTurn) {
        // Approval is a scheduling yield, not a failed worker attempt. Preserve a never-released call.
        const [task, cluster, ledger] = await Promise.all([
          client.request<UserTaskView | null>('control.userTask', { taskId, limit: 1 }),
          client.request<UserClusterView>('control.userCluster', { taskId, limit: 1 }),
          client.view(taskId),
        ]);
        const scope = cluster.scopes.find((item) => item.id === scopeId);
        const operation = ledger.operations.find((item) => item.id === issuedTurn!.operationId);
        if (
          task?.run?.state === 'PAUSED' &&
          task.run.reason === 'APPROVAL_REQUIRED' &&
          cluster.plan?.id === planId &&
          cluster.plan.state === 'ACTIVE' &&
          scope?.epoch === scopeEpoch &&
          ledger.task.ownerEpoch === issuedTurn.ownerEpoch &&
          ledger.task.inputVersion === issuedTurn.inputVersion &&
          ledger.task.contractVersion === issuedTurn.contractVersion &&
          ledger.task.authorizationVersion === issuedTurn.authorizationVersion &&
          operation?.status === 'ADMITTED'
        )
          return;
      }
      const reason = /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'CLUSTER_RUNNER_ERROR';
      await pauseFailedScope(client, taskId, planId, scopeId, scopeEpoch, reason).catch(() => {});
      options.changed?.();
    }
  })().finally(() => {
    scopes!.delete(key);
    releaseLiveness();
  });
  scopes.set(key, work);
  return work;
}
