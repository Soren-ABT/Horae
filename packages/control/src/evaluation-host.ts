import type { KernelClient } from '../../kernel/src/index.js';
import type { EvaluationTrial } from '../../kernel/src/evaluation-trials.js';
import type { UserTaskView } from '../../contracts/src/user-task.js';
import { runMemoryEvaluationTrial } from '../../kernel/src/memory-evaluation-runner.js';
import { runUserTask } from '../../kernel/src/user-runner.js';
import { ClusterSupervisor } from './cluster-supervisor.js';
import { canonicalJson } from '../../contracts/src/index.js';
import type { EvaluationAllocation } from '../../kernel/src/runtime-evaluation.js';
import { collectMemoryEvaluationTrial } from '../../kernel/src/memory-evaluation-runner.js';

type Options = Parameters<typeof runMemoryEvaluationTrial>[3];
/** Same root runner and worker supervisor as desktop; this host never allocates model turns. */
export async function driveEvaluationTask(
  client: KernelClient,
  dataDir: string,
  trial: EvaluationTrial,
  options: Options,
) {
  const controller = new AbortController();
  const roots = new Set<Promise<void>>();
  let reason: string | undefined, stopping: Promise<unknown> | undefined;
  const stop = (cause: string) => {
    if (stopping) return stopping;
    reason = cause;
    supervisor.stopAdmitting();
    supervisor.abortThrough(trial.taskId, Number.MAX_SAFE_INTEGER, true);
    stopping = client
      .request('evaluation.stopTrial', { trialId: trial.id, reason: cause })
      .finally(() => controller.abort());
    // The main drain awaits this failure; avoid an unhandled event-listener rejection.
    void stopping.catch(() => {});
    return stopping;
  };
  const failed = (error: unknown, scopeId: string | null) => {
    const code =
      error && typeof error === 'object' && 'code' in error ? String(error.code) : 'HARNESS_ERROR';
    void client
      .request('evaluation.hostError', {
        trialId: trial.id,
        scopeId,
        code,
        message: error instanceof Error ? error.message : String(error),
      })
      .catch(() => {});
    void stop(code).catch(() => {});
  };
  const startRoot = () => {
    if (roots.size || reason) return;
    const work = runUserTask(client, dataDir, trial.taskId, trial.runId, {
      ...options,
      signal: controller.signal,
    })
      .then(() => {})
      .catch((error) => failed(error, null))
      .finally(() => {
        roots.delete(work);
        supervisor.start(trial.taskId);
      });
    roots.add(work);
  };
  const supervisor = new ClusterSupervisor(client, dataDir, {
    execution: () => ({ ...options }),
    rootRunning: () => roots.size > 0,
    resumeRoot: () => startRoot(),
    changed: () => {},
    failed,
  });
  const onAbort = () => {
    void stop('EVAL_CANCELLED').catch(() => {});
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = trial.deadlineAt
    ? setTimeout(
        () => {
          void stop('EVAL_DEADLINE').catch(() => {});
        },
        Math.max(0, Math.min(2_147_483_647, trial.deadlineAt - Date.now())),
      )
    : undefined;
  try {
    if (options.signal?.aborted) await stop('EVAL_CANCELLED');
    else {
      startRoot();
      supervisor.start(trial.taskId);
    }
    do {
      await Promise.allSettled([...roots]);
      await supervisor.drain();
    } while (roots.size);
    if (stopping) await stopping;
    const current = await client.request<UserTaskView>('control.userTask', {
      taskId: trial.taskId,
      limit: 1,
    });
    if (current.run?.id === trial.runId && current.run.state === 'ACTIVE')
      await stop('EVAL_HOST_STALLED');
    await supervisor.drain();
    return reason ? { reason } : {};
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    supervisor.stopAdmitting();
    await Promise.allSettled([...roots]);
    await supervisor.drain();
  }
}
export function runRuntimeEvaluationTrial(
  client: KernelClient,
  dataDir: string,
  input: Parameters<typeof runMemoryEvaluationTrial>[2],
  options: Options,
) {
  return runMemoryEvaluationTrial(client, dataDir, input, options, (trial) =>
    driveEvaluationTask(client, dataDir, trial, options),
  );
}

/** Serial reservation prevents isolated databases from each spending the whole campaign balance. */
export async function runIsolatedEvaluationTrial(
  collector: KernelClient,
  source: KernelClient,
  dataDir: string,
  input: Parameters<typeof runMemoryEvaluationTrial>[2] & {
    slotId: string;
    backupDirectory: string;
  },
  options: Options,
) {
  const reserved = await collector.request<{ hash: string; allocation: EvaluationAllocation }>(
    'evaluation.reserveTrial',
    { id: input.experimentId, slotId: input.slotId },
  );
  const original = await source.putArtifact(canonicalJson(reserved.allocation));
  if (original.hash !== reserved.hash) throw new Error('EVAL_ALLOCATION_IDENTITY');
  await runRuntimeEvaluationTrial(
    source,
    dataDir,
    {
      experimentId: input.experimentId,
      trial: { ...input.trial, slotId: input.slotId, allocationHash: reserved.hash },
    },
    options,
  );
  return collectMemoryEvaluationTrial(source, collector, {
    experimentId: input.experimentId,
    trialId: input.trial.id,
    backupDirectory: input.backupDirectory,
  });
}
