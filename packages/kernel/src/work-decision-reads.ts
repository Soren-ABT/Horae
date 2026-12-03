import type { Store } from '../../storage/src/index.js';

export type WorkDecision = Record<string, unknown> & {
  taskId: string;
  operationId: string;
  scopeId: string | null;
  actualAction: string;
  createdSequence?: number;
};

export function orderedWorkDecisions(store: Store, taskId: string, scopeId: string | null) {
  const decisions = store
    .recordsForTask<WorkDecision>('work-decision', taskId)
    .filter((decision) => scopeId === null || decision.scopeId === scopeId);
  const sequence = new Map<string, number>();
  if (decisions.some((decision) => decision.createdSequence === undefined)) {
    // Old decisions did not store their sequence. Only a task-owned observation proves order.
    const rows = store.db
      .prepare<[string], { operationId: string; seq: number }>(
        `
      SELECT coalesce(json_extract(json,'$.detail.operationId'),json_extract(json,'$.operationId')) AS operationId, min(seq) AS seq
      FROM events WHERE task_id=? AND type IN ('UserProposalRecorded','OperationSettled')
      GROUP BY operationId`,
      )
      .all(taskId);
    for (const row of rows) sequence.set(row.operationId, row.seq);
  }
  return decisions
    .map((decision) => ({
      decision,
      sequence: decision.createdSequence ?? sequence.get(decision.operationId) ?? 0,
    }))
    .sort((a, b) => a.sequence - b.sequence)
    .slice(-32);
}

/** Scope IDs in old result rows have no task ID. Their exact producing turn must belong to this task. */
export function decisionToolObservations(store: Store, taskId: string): Map<string, string[]> {
  const rows = store.db
    .prepare<[string], { operationId: string; artifactHash: string }>(
      `
    SELECT json_extract(turn.json,'$.operationId') AS operationId, json_extract(result.json,'$.artifactHash') AS artifactHash
    FROM records turn JOIN records result ON result.kind='cluster-tool-result'
      AND json_extract(result.json,'$.scopeId')=json_extract(turn.json,'$.scopeId')
      AND json_extract(result.json,'$.turn')=json_extract(turn.json,'$.ordinal')
      AND coalesce(json_extract(result.json,'$.scopeEpoch'),1)=coalesce(json_extract(turn.json,'$.scopeEpoch'),1)
      AND coalesce(json_extract(result.json,'$.taskId'),json_extract(turn.json,'$.taskId'))=json_extract(turn.json,'$.taskId')
      AND coalesce(json_extract(result.json,'$.planId'),json_extract(turn.json,'$.planId')) IS json_extract(turn.json,'$.planId')
    WHERE turn.kind='cluster-turn' AND json_extract(turn.json,'$.taskId')=? ORDER BY result.id`,
    )
    .all(taskId);
  const byOperation = new Map<string, string[]>();
  for (const row of rows) {
    const current = byOperation.get(row.operationId);
    if (current) current.push(row.artifactHash);
    else byOperation.set(row.operationId, [row.artifactHash]);
  }
  return byOperation;
}

export function decisionDeliveries(store: Store, taskId: string) {
  return store.db
    .prepare<[string], { json: string }>(
      `
    SELECT json FROM records WHERE kind='evaluation-trial-receipt' AND json_extract(json,'$.trial.taskId')=? ORDER BY id`,
    )
    .all(taskId)
    .map((row) => {
      const receipt = JSON.parse(row.json) as {
        selectedCandidateId?: string;
        outputHash: string | null;
      };
      return { candidateId: receipt.selectedCandidateId, outputHash: receipt.outputHash };
    });
}
