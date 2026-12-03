import type { Task } from '../../contracts/src/index.js';
import type { UserRunRecord } from '../../contracts/src/user-task.js';
import type { SubagentRecord } from '../../contracts/src/subagent.js';
import type { Store } from '../../storage/src/index.js';

/** Old automatic review gates have no receipt selecting this exact candidate for human review. */
export function tasksWithLegacyReviewGate(store: Store): Task[] {
  const rows = store.db
    .prepare<[], { json: string }>(
      `
    SELECT task.json FROM records task
    JOIN records root ON root.kind='user-root' AND root.id=task.id
    LEFT JOIN records state ON state.kind='user-state' AND state.id=task.id
    WHERE task.kind='task' AND json_extract(task.json,'$.status')='VERIFYING'
    AND NOT EXISTS (
      SELECT 1 FROM records selection JOIN records version
        ON version.kind='candidate-version' AND version.id=json_extract(selection.json,'$.candidateId')
      WHERE selection.kind='candidate-selection' AND json_extract(selection.json,'$.taskId')=task.id
        AND json_extract(selection.json,'$.artifactHash')=json_extract(state.json,'$.candidate.artifactHash')
        AND json_extract(version.json,'$.turnId')=json_extract(state.json,'$.candidate.turnId')
        AND json_extract(version.json,'$.inputVersion')=json_extract(task.json,'$.inputVersion')
        AND json_extract(version.json,'$.contractVersion')=json_extract(task.json,'$.contractVersion')
    ) ORDER BY task.id`,
    )
    .all();
  return rows.map((row) => JSON.parse(row.json) as Task);
}

export function unfinishedUserRuns(store: Store): UserRunRecord[] {
  const rows = store.db
    .prepare<[], { json: string }>(
      `
    SELECT json FROM records WHERE kind='user-run' AND json_extract(json,'$.state') IN ('ACTIVE','PAUSING') ORDER BY id`,
    )
    .all();
  return rows.map((row) => JSON.parse(row.json) as UserRunRecord);
}

export function pendingRuntimeSwitchTaskIds(store: Store): string[] {
  return store.db
    .prepare(
      `SELECT json_extract(json,'$.taskId') FROM records
    WHERE kind='runtime-switch-current' AND json_extract(json,'$.state') IN ('DRAINING','BLOCKED') ORDER BY id`,
    )
    .pluck()
    .all() as string[];
}

export function unsettledSubagents(store: Store): SubagentRecord[] {
  return store.db
    .prepare<[], { json: string }>(
      `SELECT json FROM records
    WHERE kind='subagent' AND coalesce(json_extract(json,'$.settledAt'),'')='' ORDER BY id`,
    )
    .all()
    .map((row) => JSON.parse(row.json) as SubagentRecord);
}

export function recoverableImports<T>(
  store: Store,
  kind: 'attachment-intake' | 'knowledge-pdf-import',
  ownerEpoch: number,
): T[] {
  const rows = store.db
    .prepare<[string, number], { json: string }>(
      `SELECT json FROM records
    WHERE kind IN ('attachment-intake','knowledge-pdf-import') AND kind=?
      AND coalesce(json_extract(json,'$.state'),'') NOT IN ('READY','FAILED','CANCELLED')
      AND (kind!='attachment-intake' OR coalesce(json_extract(json,'$.state'),'')!='PARTIAL')
      AND coalesce(json_extract(json,'$.ownerEpoch'),0) < ? ORDER BY id`,
    )
    .all(kind, ownerEpoch);
  return rows.map((row) => JSON.parse(row.json) as T);
}
