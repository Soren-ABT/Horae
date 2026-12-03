import type { KernelClient } from './index.js';
import { runUserTask } from './user-runner.js';
import type { ModelExecutionOptions } from './model-runner.js';
import type { ProjectExecutionOptions } from './project-runner.js';
import type { ExecutionRunnerOptions } from './execution-runner.js';
import type { EvaluationTrial } from './evaluation-trials.js';
import type { EvaluationOutcome } from '../../contracts/src/runtime-learning.js';
import { HoraeError } from '../../contracts/src/index.js';
export type EvaluationTrialDriver = (trial: EvaluationTrial) => Promise<{ reason?: string }>;

/** Kernel wrapper; ULTRA requires the control-layer driver for its complete team lifecycle. */
export async function runMemoryEvaluationTrial(
  client: KernelClient,
  dataDir: string,
  input: {
    experimentId: string;
    trial: Omit<
      EvaluationTrial,
      | 'architecture'
      | 'resourcesHash'
      | 'initialStateHash'
      | 'startedAt'
      | 'startSequence'
      | 'inputVersion'
      | 'authorizationVersion'
      | 'contractVersion'
    >;
  },
  options: ModelExecutionOptions & ProjectExecutionOptions & ExecutionRunnerOptions,
  drive?: EvaluationTrialDriver,
) {
  if (!drive) {
    const current = await client.request<import('../../contracts/src/user-task.js').UserTaskView>(
      'control.userTask',
      { taskId: input.trial.taskId, limit: 1 },
    );
    if (current.runtime?.binding.architecture === 'ULTRA')
      throw new HoraeError(
        'EVAL_TEAM_HOST_REQUIRED',
        'Use the control evaluation host to drive ULTRA workers and root resumption',
      );
  }
  const trial = await client.request<EvaluationTrial>('evaluation.bindTrial', input);
  if (!drive && trial.architecture === 'ULTRA')
    throw new HoraeError(
      'EVAL_TEAM_HOST_REQUIRED',
      'Use the control evaluation host to drive ULTRA workers and root resumption',
    );
  const result = drive
    ? await drive(trial)
    : (await runUserTask(client, dataDir, input.trial.taskId, input.trial.runId, options), {});
  await client.request('evaluation.closeTrial', { trialId: trial.id, ...result });
  return client.request<EvaluationOutcome>('evaluation.settleTrial', {
    experimentId: input.experimentId,
    trialId: input.trial.id,
  });
}

/** Collect a verified isolated run, including checkpoint continuations, into the original experiment. */
export async function collectMemoryEvaluationTrial(
  source: KernelClient,
  collector: KernelClient,
  input: { experimentId: string; trialId: string; backupDirectory: string },
) {
  await source.backup(input.backupDirectory);
  return collector.request<EvaluationOutcome>('evaluation.importTrial', {
    id: input.experimentId,
    trialId: input.trialId,
    backupDirectory: input.backupDirectory,
  });
}
