import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { experimentRecords } from '../../storage/src/evaluation-records.js';
import { HoraeError } from '../../contracts/src/index.js';
import type { EvaluationTrial, EvaluationTrialReceipt } from './evaluation-trials.js';
import type { EvaluationPack } from '../../contracts/src/runtime-learning.js';
import type { MemoryCheckpointClone } from './evaluation-checkpoint.js';
import { MemoryPolicyEvolutionAuthority } from './memory-policy-evolution.js';
import { evaluationPrefixCost } from './evaluation-prefix-cost.js';

/** One admission check shared by model and execution issuance; the existing ledger owns costs. */
export function assertEvaluationCanIssue(store: Store, artifacts: ArtifactStore, taskId: string) {
  const current = (t: EvaluationTrial) => {
    const clone = store.getRecord<MemoryCheckpointClone>('memory-evaluation-clone', t.taskId);
    return !clone || t.startSequence > clone.prefix.eventCutoff;
  };
  const trial = store.recordsForTask<EvaluationTrial>('evaluation-trial', taskId).find(current);
  if (!trial) return;
  if (
    store.getRecord('evaluation-trial-terminal', trial.id) ||
    store.getRecord('evaluation-trial-closed', trial.id) ||
    store.getRecord('evaluation-trial-settled', trial.id)
  )
    throw new HoraeError('EVAL_TRIAL_CLOSED', 'A finished trial cannot issue additional work');
  const experiment = store.getRecord<{
    packHash: string;
    deadline: number;
    maxCalls: number;
    phase: string;
    candidateHashes: string[];
  }>('runtime-experiment', trial.experimentId)!;
  const pack = JSON.parse(artifacts.read(experiment.packHash).toString('utf8')) as EvaluationPack;
  const trials = experimentRecords<EvaluationTrial>(
    store,
    'evaluation-trial',
    trial.experimentId,
  ).filter(current);
  const search = new MemoryPolicyEvolutionAuthority(store, artifacts).searchCost(
    experiment.candidateHashes,
    trials.map((t) => t.taskId),
    true,
  );
  const prefixCost = evaluationPrefixCost(store, trial.experimentId);
  const count = (t: EvaluationTrial) => {
    const settled = store.getRecord<{ receiptHash: string }>('evaluation-trial-settled', t.id);
    if (settled) {
      const r = store.getRecord<EvaluationTrialReceipt>(
        'evaluation-trial-receipt',
        settled.receiptHash,
      )!;
      return r.cost.modelCalls + r.cost.verificationCalls;
    }
    const prefix = t.checkpointHash
      ? store.getRecord<MemoryCheckpointClone>('memory-evaluation-clone', t.taskId)?.prefix
      : null;
    return store.db
      .prepare<[string, string, string, string], { calls: number }>(
        `SELECT (SELECT count(*) FROM records WHERE kind='operation' AND json_extract(json,'$.taskId')=?
        AND json_extract(json,'$.capability')='model.generate' AND json_extract(json,'$.id') NOT IN (SELECT value FROM json_each(?))) +
        (SELECT count(*) FROM records WHERE kind='execution-job' AND json_extract(json,'$.taskId')=?
        AND json_extract(json,'$.id') NOT IN (SELECT value FROM json_each(?))) AS calls`,
      )
      .get(
        t.taskId,
        JSON.stringify(prefix?.operationIds ?? []),
        t.taskId,
        JSON.stringify(prefix?.jobIds ?? []),
      )!.calls;
  };
  const taskCalls = count(trial);
  if (
    experiment.phase === 'COMPLETE' ||
    Date.now() >= experiment.deadline ||
    Date.now() - trial.startedAt >=
      Math.min(pack.limits.elapsedMs, pack.delegation?.perTaskElapsedMs ?? Infinity) ||
    taskCalls + 1 > Math.min(pack.limits.calls, trial.callLimit ?? Infinity) ||
    trials.reduce((n, t) => n + (t.id === trial.id ? taskCalls : count(t)), 0) +
      search.modelCalls +
      search.verificationCalls +
      prefixCost.modelCalls +
      prefixCost.verificationCalls +
      1 >
      experiment.maxCalls
  )
    throw new HoraeError(
      'EVAL_BUDGET_EXHAUSTED',
      'The frozen evaluation call or time budget is exhausted',
    );
}
