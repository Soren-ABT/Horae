import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalJson } from '../../contracts/src/index.js';
import {
  ExecutionActionResultSchema,
  type ExecutionActionResult,
  type ExecutionHandle,
  type PreparedExecution,
} from '../../contracts/src/execution.js';
import type { ExecutionActionRelease, ExecutionJob } from '../../contracts/src/user-execution.js';
import { DockerExecutionBackend } from '../../execution/src/index.js';
import { KernelClient, type TaskView } from './index.js';
import type { ProgramBrokerResponse } from '../../contracts/src/program-broker.js';

/** Test injection is constructor-only; no transport, renderer or model selects a backend. */
export type ExecutionBackend = Pick<
  DockerExecutionBackend,
  'probe' | 'prepare' | 'start' | 'inspect' | 'cancel' | 'collect' | 'cleanup'
>;
export type ExecutionPhase =
  | 'after-action-release'
  | 'after-action-effect'
  | 'after-action-artifact'
  | 'after-action-settlement';
export interface ExecutionRunnerOptions {
  executionBackend?: ExecutionBackend;
  executionBarrier?: (
    phase: ExecutionPhase,
    jobId: string,
    kind: ExecutionActionResult['kind'],
  ) => Promise<void>;
}

const active = new WeakMap<KernelClient, Map<string, Promise<TaskView>>>();

async function perform(
  backend: ExecutionBackend,
  kind: ExecutionActionResult['kind'],
  descriptor: PreparedExecution,
  handle: ExecutionHandle | null,
  client: KernelClient,
): Promise<ExecutionActionResult> {
  switch (kind) {
    case 'PREPARE':
      return { kind, result: await backend.prepare(descriptor) };
    case 'START':
      return {
        kind,
        result: await backend.start(
          descriptor,
          handle ?? undefined,
          descriptor.request.programBroker
            ? {
                request: (input) =>
                  client.request<ProgramBrokerResponse>('execution.programTool', {
                    taskId: descriptor.request.taskId,
                    request: input,
                  }),
                canContinue: () =>
                  client.request<boolean>('execution.programActive', {
                    taskId: descriptor.request.taskId,
                    jobId: descriptor.request.jobId,
                  }),
              }
            : undefined,
        ),
      };
    case 'INSPECT':
      return { kind, result: await backend.inspect(descriptor, handle ?? undefined) };
    case 'STOP':
      return { kind, result: await backend.cancel(descriptor, handle ?? undefined) };
    case 'COLLECT':
      return { kind, result: await backend.collect(descriptor, handle ?? undefined) };
    case 'CLEANUP':
      return { kind, result: await backend.cleanup(descriptor, handle ?? undefined) };
  }
}

function uncertain(kind: ExecutionActionResult['kind']): ExecutionActionResult {
  const reason =
    'Execution backend did not return a valid observation; reconcile the original job identity.';
  switch (kind) {
    case 'PREPARE':
      return { kind, result: { status: 'UNKNOWN', handle: null, reason } };
    case 'COLLECT':
      return { kind, result: { status: 'UNKNOWN', output: null, reason } };
    case 'CLEANUP':
      return { kind, result: { status: 'UNKNOWN', reason } };
    default:
      return {
        kind,
        result: {
          state: 'UNKNOWN',
          handle: null,
          exitCode: null,
          oomKilled: null,
          startedAt: null,
          finishedAt: null,
          observedAt: new Date().toISOString(),
          reason,
        },
      };
  }
}

/** Each external action follows its durable release. Abort of a model request never skips cleanup. */
export function runExecutionJob(
  client: KernelClient,
  dataDir: string,
  taskId: string,
  jobId: string,
  options: ExecutionRunnerOptions & { reconcile?: boolean } = {},
): Promise<TaskView> {
  let jobs = active.get(client);
  if (!jobs) {
    jobs = new Map();
    active.set(client, jobs);
  }
  if (jobs.has(jobId)) return jobs.get(jobId)!;
  const backend = options.executionBackend ?? new DockerExecutionBackend(dataDir);
  const work = (async () => {
    for (;;) {
      const current = await client.view(taskId);
      const issued = await client.request<ExecutionActionRelease>('execution.claimAction', {
        id: randomUUID(),
        taskId,
        ownerEpoch: current.task.ownerEpoch,
        jobId,
        reconcile: options.reconcile ?? false,
      });
      if (!issued.released || !issued.action) return client.view(taskId);
      const { action, descriptor, handle } = issued;
      await options.executionBarrier?.('after-action-release', jobId, action.kind);
      let result: ExecutionActionResult;
      try {
        result = ExecutionActionResultSchema.parse(
          await perform(backend, action.kind, descriptor, handle, client),
        );
      } catch {
        // A timeout or transport failure is not proof the effect did not happen.
        result = uncertain(action.kind);
      }
      await options.executionBarrier?.('after-action-effect', jobId, action.kind);
      const artifact = await client.putArtifact(canonicalJson(result));
      await options.executionBarrier?.('after-action-artifact', jobId, action.kind);
      let settled: TaskView | undefined;
      for (let retry = 0; retry < 3; retry++) {
        const latest = await client.view(taskId);
        try {
          settled = await client.request<TaskView>('execution.observe', {
            id: randomUUID(),
            taskId,
            ownerEpoch: latest.task.ownerEpoch,
            jobId,
            actionId: action.id,
            resultArtifactHash: artifact.hash,
          });
          break;
        } catch (error) {
          if (
            retry < 2 &&
            error &&
            typeof error === 'object' &&
            'code' in error &&
            error.code === 'STALE_OWNER'
          )
            continue;
          throw error;
        }
      }
      await options.executionBarrier?.('after-action-settlement', jobId, action.kind);
      const value = result.result;
      // Keep uncertainty observable, rather than spinning or repeating effects.
      if (
        ('state' in value && value.state === 'UNKNOWN') ||
        ('status' in value &&
          (value.status === 'UNKNOWN' || (value.status === 'ERROR' && action.kind !== 'PREPARE')))
      )
        return settled!;
      if (action.kind === 'CLEANUP') return settled!;
      if ('state' in value && value.state === 'RUNNING') await delay(250);
    }
  })().finally(() => jobs!.delete(jobId));
  jobs.set(jobId, work);
  return work;
}

/** Full historical ledger, including revoked scopes. Never needs an API key or dispatches a model. */
export async function reconcileExecutionJobs(
  client: KernelClient,
  dataDir: string,
  taskId: string,
  options: ExecutionRunnerOptions & { jobId?: string } = {},
): Promise<TaskView> {
  const pending = await client.request<ExecutionJob[]>('execution.pending', { taskId });
  for (const job of pending) {
    if (options.jobId && job.id !== options.jobId) continue;
    const running = active.get(client)?.get(job.id);
    if (running) {
      // A concurrent cancellation must not disappear into the old runner's
      // UNKNOWN return. Wait for its observation, then perform a new safe pass.
      await running.catch(() => {});
      const remaining = await client.request<ExecutionJob[]>('execution.pending', { taskId });
      if (!remaining.some((entry) => entry.id === job.id)) continue;
    }
    await runExecutionJob(client, dataDir, taskId, job.id, { ...options, reconcile: true });
  }
  return client.view(taskId);
}
