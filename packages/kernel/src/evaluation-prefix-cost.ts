import { ArtifactStore, type Store } from '../../storage/src/index.js';
import { experimentRecords } from '../../storage/src/evaluation-records.js';
import { HoraeError, type Operation, type Task } from '../../contracts/src/index.js';
import type { EvaluationCost, EvaluationPack } from '../../contracts/src/runtime-learning.js';
import type { UserToolRequest } from '../../contracts/src/user-task.js';
import type { ExecutionJob } from '../../contracts/src/user-execution.js';
import type { EvaluationTrial } from './evaluation-trials.js';
import type { MemoryCheckpoint } from './evaluation-checkpoint.js';
import { withEvaluationEvidence } from './evaluation-evidence.js';

function missingEvidence(): never {
  throw new HoraeError(
    'EVAL_PREFIX_EVIDENCE_REQUIRED',
    'Retain the settled checkpoint preparation ledger for its original task.',
  );
}

function* checkpointRecords<T>(store: Store, kind: string, taskId: string, ids: string[]) {
  if (!ids.length) return;
  const rows = store.db
    .prepare<[string, string, string], { json: string | null }>(
      `SELECT r.json FROM json_each(?) ids LEFT JOIN records r
     ON r.kind=? AND r.id=ids.value AND json_extract(r.json,'$.id')=ids.value AND json_extract(r.json,'$.taskId')=?`,
    )
    .iterate(JSON.stringify(ids), kind, taskId);
  for (const { json } of rows) {
    if (!json) missingEvidence();
    yield JSON.parse(json) as T;
  }
}

class CheckpointCosts {
  readonly total: EvaluationCost = {
    modelCalls: 0,
    verificationCalls: 0,
    elapsedMs: 0,
    repeatedWork: 0,
    costMicroUsd: 0,
  };
  private readonly tasks = new Map<
    string,
    {
      operations: Set<string>;
      tools: Set<string>;
      jobs: Set<string>;
      elapsedMs: number;
    }
  >();

  add(ledger: Store, prefix: MemoryCheckpoint) {
    const task = ledger.getRecord<Task>('task', prefix.taskId);
    if (!task || task.id !== prefix.taskId) missingEvidence();
    const seen = this.tasks.get(task.id) ?? {
      operations: new Set<string>(),
      tools: new Set<string>(),
      jobs: new Set<string>(),
      elapsedMs: 0,
    };
    this.tasks.set(task.id, seen);
    for (const op of checkpointRecords<Operation>(
      ledger,
      'operation',
      task.id,
      prefix.operationIds,
    )) {
      if (op.actualCost == null || ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(op.status))
        missingEvidence();
      if (seen.operations.has(op.id)) continue;
      seen.operations.add(op.id);
      if (op.capability === 'model.generate') this.total.modelCalls++;
      if (task.budgetUnit === 'microUSD') this.total.costMicroUsd += op.actualCost;
    }
    for (const tool of checkpointRecords<UserToolRequest>(
      ledger,
      'user-tool-request',
      task.id,
      prefix.toolIds,
    )) {
      if (['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(tool.state)) missingEvidence();
      if (seen.tools.has(tool.id)) continue;
      seen.tools.add(tool.id);
      this.total.repeatedWork += Math.max(0, (tool.attempt ?? 1) - 1);
    }
    for (const job of checkpointRecords<ExecutionJob>(
      ledger,
      'execution-job',
      task.id,
      prefix.jobIds,
    )) {
      if (job.state !== 'CLEANED') missingEvidence();
      if (seen.jobs.has(job.id)) continue;
      seen.jobs.add(job.id);
      this.total.verificationCalls++;
    }
    if (!prefix.eventCutoff) return;
    const range = ledger.db
      .prepare<[string, number, string, number], { first: number | null; last: number | null }>(
        `SELECT (SELECT created_at FROM events WHERE task_id=? AND seq<=? ORDER BY seq LIMIT 1) AS first,
              (SELECT created_at FROM events WHERE task_id=? AND seq=?) AS last`,
      )
      .get(task.id, prefix.eventCutoff, task.id, prefix.eventCutoff)!;
    if (range.first === null || range.last === null) missingEvidence();
    const elapsed = Math.max(seen.elapsedMs, range.last - range.first);
    this.total.elapsedMs += elapsed - seen.elapsedMs;
    seen.elapsedMs = elapsed;
  }
}

export function checkpointPreparationCost(
  store: Store,
  prefix: MemoryCheckpoint | null | undefined,
) {
  const costs = new CheckpointCosts();
  if (prefix) costs.add(store, prefix);
  return costs.total;
}

/** Shared preparation is charged once across all checkpoints belonging to the same task. */
export function evaluationPrefixCost(store: Store, experimentId: string): EvaluationCost {
  const costs = new CheckpointCosts();
  const experiment = store.getRecord<{ packHash: string }>('runtime-experiment', experimentId);
  if (!experiment) return costs.total;
  const artifacts = new ArtifactStore(store.dataDir, { readOnly: true });
  try {
    const pack = JSON.parse(artifacts.read(experiment.packHash).toString('utf8')) as EvaluationPack;
    if (pack.version !== 3) return costs.total;
    const trials = experimentRecords<EvaluationTrial>(store, 'evaluation-trial', experimentId);
    const trialByCheckpoint = new Map<string, EvaluationTrial>();
    for (const trial of trials) {
      if (trial.checkpointHash && !trialByCheckpoint.has(trial.checkpointHash))
        trialByCheckpoint.set(trial.checkpointHash, trial);
    }
    const checkpoints = new Set(
      pack.cases.flatMap((entry) => (entry.checkpointHash ? [entry.checkpointHash] : [])),
    );
    for (const hash of checkpoints) {
      const prefix = JSON.parse(artifacts.read(hash).toString('utf8')) as MemoryCheckpoint;
      const trial = trialByCheckpoint.get(hash);
      if (trial)
        withEvaluationEvidence(store, artifacts, trial.id, trial.taskId, (ledger) =>
          costs.add(ledger, prefix),
        );
      else costs.add(store, prefix);
    }
    return costs.total;
  } finally {
    artifacts.close();
  }
}
