import { randomUUID } from 'node:crypto';
import { runSubagent } from './subagent-runner.js';
import type { SubagentRecord } from '../../contracts/src/subagent.js';
import { HoraeError } from '../../contracts/src/index.js';
import { allowsAssistantPreview } from '../../contracts/src/assistant-preview.js';
import { dialogueAwarePreview } from './native-dialogue-text.js';
import { attributionAwarePreview } from './native-dialogue-attribution-preview.js';
import type {
  UserNextTurnResult,
  UserTaskView,
  UserToolBatchPlan,
  UserToolNextResult,
  UserToolRequest,
  UserTurnRecord,
} from '../../contracts/src/user-task.js';
import { KernelClient, type TaskView } from './index.js';
import {
  executePreparedModelTurn,
  reconcileModelOperation,
  type ModelExecutionOptions,
  type ModelStreamObserver,
} from './model-runner.js';
import { executeReleasedProjectTool, type ProjectExecutionOptions } from './project-runner.js';
import type { BrowserExecutionPort } from './browser-runner.js';
import { executeReleasedKnowledgeTool } from './knowledge-runner.js';
import { runReleasedToolBatch } from './tool-batch-runner.js';
import { isLocalExecutionRunning, scopeExecutionKey } from './runtime-liveness.js';
import { SingleRuntimeController, type RootExecutionPort } from './single-runtime-controller.js';
import { UltraRuntimeController } from './ultra-runtime-controller.js';
import { runContextManagement } from './context-manager-runner.js';
import type { UserClusterView } from '../../contracts/src/cluster.js';
import { UserRunLifecycle, type LifecyclePort } from './user-run-lifecycle.js';
import {
  runExecutionJob,
  reconcileExecutionJobs,
  type ExecutionRunnerOptions,
} from './execution-runner.js';

const active = new WeakMap<KernelClient, Map<string, { runId: string; work: Promise<TaskView> }>>();
const reconciling = new WeakMap<KernelClient, Map<string, Promise<TaskView>>>();

async function state(client: KernelClient, taskId: string): Promise<UserTaskView> {
  const result = await client.request<UserTaskView | null>('control.userTask', { taskId });
  if (!result) throw new HoraeError('USER_TASK_REQUIRED', 'A durable user task is required');
  return result;
}

type ToolReleaseOptions = ModelExecutionOptions &
  ProjectExecutionOptions &
  ExecutionRunnerOptions & { signal?: AbortSignal };

type UserRunOptions = Omit<ToolReleaseOptions, 'observeStream'> & {
  modelExecutionAllowed?: boolean;
  allowBilateralParallel?: boolean;
  /** One-shot internal delegates never start an independent memory-maintenance run. */
  skipMemoryMaintenance?: boolean;
  /** Desktop-only browser executor; omitted in headless and evaluation runs. */
  browser?: BrowserExecutionPort;
  lifecycle?: LifecyclePort;
  /** Trusted broker observer; never supplied by the renderer or a model. */
  onModelTurn?: (
    turn: UserTurnRecord | null,
    abort?: () => void,
    operationId?: string,
  ) => ModelStreamObserver | void;
};

/** One released call: dispatch it to the executor its descriptor names. */
async function releaseTool(
  client: KernelClient,
  dataDir: string,
  taskId: string,
  tool: UserToolNextResult,
  options: ToolReleaseOptions,
): Promise<void> {
  if (tool.subagent) await runSubagent(client, dataDir, tool.subagent, options);
  else if (tool.descriptor && 'knowledge' in tool.descriptor)
    await executeReleasedKnowledgeTool(client, dataDir, tool, options);
  else if (tool.descriptor && 'executionJobId' in tool.descriptor && tool.descriptor.executionJobId)
    await runExecutionJob(client, dataDir, taskId, tool.descriptor.executionJobId, options);
  else await executeReleasedProjectTool(client, dataDir, tool, options);
}

async function executeIssuedRootTurn(
  client: KernelClient,
  dataDir: string,
  turn: UserTurnRecord,
  execution: NonNullable<UserNextTurnResult['execution']>,
  options: UserRunOptions,
): Promise<void> {
  const turnAbort = new AbortController();
  const observer = options.onModelTurn?.(turn, () => turnAbort.abort());
  const observeStream =
    execution.request.native && observer && allowsAssistantPreview(turn)
      ? attributionAwarePreview(
          execution.request,
          dialogueAwarePreview(execution.request, observer),
        )
      : undefined;
  try {
    await executePreparedModelTurn(client, dataDir, execution, {
      ...options,
      ...(observeStream ? { observeStream } : {}),
      signal: options.signal
        ? AbortSignal.any([options.signal, turnAbort.signal])
        : turnAbort.signal,
    });
  } finally {
    options.onModelTurn?.(null, undefined, turn.operationId);
  }
}

async function executeIssuedRootBatch(
  client: KernelClient,
  dataDir: string,
  issued: UserNextTurnResult,
  options: UserRunOptions,
) {
  const { turn, execution, parallel } = issued;
  if (!turn || !execution) return;
  if (!parallel?.length) return executeIssuedRootTurn(client, dataDir, turn, execution, options);
  const batch = new Map(
    [{ turn, execution }, ...parallel].map((item) => [item.turn.operationId, item]),
  );
  const completed = await Promise.allSettled(
    [...batch.values()].map(({ turn, execution }) =>
      executeIssuedRootTurn(client, dataDir, turn, execution, options),
    ),
  );
  // Each seat settles its own durable operation before the next actor step.
  const failed = completed.find((item) => item.status === 'rejected');
  if (failed) throw failed.reason;
}

/** Execute only persisted run authorization and actor-issued turns. No local turn allocation. */
export function runUserTask(
  client: KernelClient,
  dataDir: string,
  taskId: string,
  runId: string,
  input: UserRunOptions,
): Promise<TaskView> {
  let runs = active.get(client);
  if (!runs) {
    runs = new Map();
    active.set(client, runs);
  }
  const previous = runs.get(taskId);
  if (previous?.runId === runId) return previous.work;
  const options = Object.freeze({ ...input, cancelTaskOnAbort: false });
  const lifecycle = new UserRunLifecycle(options.lifecycle, options.signal);
  const port: RootExecutionPort = {
    current: () => state(client, taskId),
    step: async (current, allowModel) => {
      const run = current.run;
      if (options.signal?.aborted || !run || run.id !== runId)
        return { view: current.view, again: false };
      if (
        (options.expectedInputVersion !== undefined &&
          options.expectedInputVersion !== current.view.task.inputVersion) ||
        (options.expectedContractVersion !== undefined &&
          options.expectedContractVersion !== current.view.task.contractVersion)
      )
        return { view: current.view, again: false };
      // A tool request from the last authorized model turn remains real work
      // even when STEP_LIMIT forbids another model request. The actor decides
      // whether pause, cancellation, costs or narrowed permissions bar release.
      //
      // A batch whose head is a read releases its whole lane up front, so the
      // independent reads can overlap. Every release is still the actor's own
      // transaction, in recorded order; the plan can only shrink the lane.
      const plan = await client.request<UserToolBatchPlan>('user.toolBatch', {
        id: randomUUID(),
        taskId,
        ownerEpoch: current.view.task.ownerEpoch,
      });
      await lifecycle.before(
        current,
        plan.members.map(({ requestId }) => requestId),
      );
      if (options.signal?.aborted) return { view: current.view, again: false };
      if (plan.members.length > 1) {
        const releases: UserToolNextResult[] = [];
        for (const member of plan.members) {
          const released = await client.request<UserToolNextResult>('user.toolNext', {
            id: randomUUID(),
            taskId,
            ownerEpoch: current.view.task.ownerEpoch,
            requestId: member.requestId,
          });
          if (!released.released) break;
          releases.push(released);
        }
        if (releases.length > 1) {
          const view = await runReleasedToolBatch(client, dataDir, releases, options);
          await lifecycle.after(current, releases);
          return { view, again: true };
        }
        if (releases.length === 1) {
          await releaseTool(client, dataDir, taskId, releases[0]!, options);
          await lifecycle.after(current, releases);
          return { view: releases[0]!.view, again: true };
        }
      }
      const tool = await client.request<UserToolNextResult>('user.toolNext', {
        id: randomUUID(),
        taskId,
        ownerEpoch: current.view.task.ownerEpoch,
      });
      if (tool.released) {
        await releaseTool(client, dataDir, taskId, tool, options);
        await lifecycle.after(current, [tool]);
        return { view: tool.view, again: true };
      }
      await lifecycle.after(current, [tool]);
      if (tool.request?.reason === 'PLUGIN_HOOK_VETO') return { view: tool.view, again: true };
      if (run.state !== 'ACTIVE') return { view: tool.view, again: false };
      if (!allowModel || options.modelExecutionAllowed === false)
        return { view: tool.view, again: false };
      const issued = await client.request<UserNextTurnResult>('user.nextTurn', {
        id: randomUUID(),
        taskId,
        ownerEpoch: current.view.task.ownerEpoch,
        runId,
        ...(options.allowBilateralParallel ? { allowBilateralParallel: true } : {}),
      });
      if (issued.contextJobId) {
        const again = await runContextManagement(
          client,
          dataDir,
          taskId,
          issued.contextJobId,
          options,
        );
        return { view: await client.view(taskId), again };
      }
      if (!issued.turn || !issued.execution) return { view: issued.view, again: false };
      try {
        await executeIssuedRootBatch(client, dataDir, issued, options);
      } catch (error) {
        // A concurrently committed pause/input/cancel owns the boundary. Never reopen it.
        const latest = await state(client, taskId);
        if (
          options.signal?.aborted ||
          latest.run?.id !== runId ||
          latest.run.state !== 'ACTIVE' ||
          latest.view.task.inputVersion !== issued.execution.inputVersion ||
          latest.view.task.contractVersion !== issued.execution.contractVersion
        )
          return { view: latest.view, again: false };
        throw error;
      }
      return { view: current.view, again: true };
    },
  };
  const work = (async () => {
    await previous?.work.catch(() => {});
    const current = await port.current();
    if (current.run?.id !== runId) return current.view;
    await lifecycle.entering(current);
    const result =
      current.runtime?.binding.architecture === 'ULTRA'
        ? await new UltraRuntimeController(port, () =>
            client.request<UserClusterView>('control.userCluster', { taskId }),
          ).run()
        : await new SingleRuntimeController(port).run();
    const ended = await port.current();
    if (ended.run?.id === runId) await lifecycle.stopped(ended);
    if (
      !options.signal?.aborted &&
      !options.skipMemoryMaintenance &&
      options.modelExecutionAllowed !== false &&
      ended.run?.id === runId &&
      !['DRAINING', 'BLOCKED'].includes(ended.runtime?.architectureSwitch?.state ?? '') &&
      ended.run?.reason !== 'USER_PAUSED'
    )
      await runMemoryMaintenance(client, dataDir, taskId, options);
    return result;
  })().finally(() => {
    if (runs!.get(taskId)?.work === work) runs!.delete(taskId);
  });
  runs.set(taskId, { runId, work });
  return work;
}

export async function runMemoryMaintenance(
  client: KernelClient,
  dataDir: string,
  taskId: string,
  options: ModelExecutionOptions,
) {
  const view = await client.view(taskId);
  const job = await client.request<
    import('../../contracts/src/context-management.js').ContextJob | null
  >('memory.maintenanceNext', { taskId, ownerEpoch: view.task.ownerEpoch });
  if (job) await runContextManagement(client, dataDir, taskId, job.id, options);
}

/** Local evidence reconciliation only. No key lookup, nextTurn, release or model acceptance. */
export function reconcileUserTask(
  client: KernelClient,
  dataDir: string,
  taskId: string,
  options: ExecutionRunnerOptions = {},
): Promise<TaskView> {
  let tasks = reconciling.get(client);
  if (!tasks) {
    tasks = new Map();
    reconciling.set(client, tasks);
  }
  const existing = tasks.get(taskId);
  if (existing) return existing;
  const work = reconcileTask(client, dataDir, taskId, options).finally(() => tasks!.delete(taskId));
  tasks.set(taskId, work);
  return work;
}

async function reconcileTask(
  client: KernelClient,
  dataDir: string,
  taskId: string,
  options: ExecutionRunnerOptions,
): Promise<TaskView> {
  await state(client, taskId);
  await reconcileExecutionJobs(client, dataDir, taskId, options);
  if (active.get(client)?.has(taskId)) return client.view(taskId);
  // Reconcile original child spools before releasing the parent's escrow. This
  // path never creates a child, issues a turn or repeats a provider request.
  for (const child of await client.request<SubagentRecord[]>('subagent.list', { taskId })) {
    if (child.settledAt || child.state === 'RUNNING') continue;
    await reconcileUserTask(client, dataDir, child.childTaskId, options);
    await client.request('subagent.settle', { id: randomUUID(), taskId, subagentId: child.id });
  }
  // Internal full ledger is deliberate; the renderer's paged projection is not authority.
  let view = await client.view(taskId);
  for (const operation of view.operations.filter(
    (op) => op.capability === 'model.generate' && ['DISPATCHED', 'UNKNOWN'].includes(op.status),
  ))
    view = await reconcileModelOperation(client, dataDir, taskId, operation.id);
  // Only already released immutable reads or deterministic artifact edits may be recovered.
  // This path cannot release a QUEUED request or dispatch another model turn.
  for (;;) {
    const current = await state(client, taskId);
    const pending = await client.request<UserToolRequest[]>('user.toolPending', { taskId });
    const cluster = await client.request<UserClusterView>('control.userCluster', { taskId });
    const request = pending.find((tool) => {
      if (
        tool.call.name === 'workspace.run' ||
        !['DISPATCHED', 'RECOVERY_REQUIRED'].includes(tool.state)
      )
        return false;
      const scope = cluster.scopes.find((scope) => scope.pendingToolRequestId === tool.id);
      if (!scope) return true;
      return (
        cluster.plan?.state === 'ACTIVE' &&
        scope.state === 'WAITING' &&
        !isLocalExecutionRunning(
          client,
          scopeExecutionKey(taskId, cluster.plan.id, scope.id, scope.epoch),
        )
      );
    });
    if (!request) break;
    const scope = cluster.scopes.find((scope) => scope.pendingToolRequestId === request.id);
    const issued = await client.request<UserToolNextResult>('user.toolRecover', {
      id: randomUUID(),
      taskId,
      ownerEpoch: current.view.task.ownerEpoch,
      requestId: request.id,
      ...(scope && cluster.plan
        ? {
            scope: {
              planId: cluster.plan.id,
              scopeId: scope.id,
              scopeEpoch: scope.epoch,
              requestId: request.id,
            },
          }
        : {}),
    });
    if (!issued.released) break;
    view =
      issued.descriptor && 'knowledge' in issued.descriptor
        ? await executeReleasedKnowledgeTool(client, dataDir, issued)
        : await executeReleasedProjectTool(client, dataDir, issued);
  }
  return view;
}
