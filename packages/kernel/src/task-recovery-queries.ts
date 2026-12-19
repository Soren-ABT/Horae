import type { Task } from '../../contracts/src/index.js';
import type { UserRunRecord } from '../../contracts/src/user-task.js';
import type { SubagentRecord } from '../../contracts/src/subagent.js';
import type { Store } from '../../storage/src/index.js';

/** Active user chats from builds that required acceptance of a reply. */
export function tasksWithLegacyReviewGate(store: Store): Task[] {
  const rows = store.db
    .prepare<[], { json: string }>(
      `
    SELECT task.json FROM records task
    JOIN records root ON root.kind='user-root' AND root.id=task.id
    WHERE task.kind='task' AND json_extract(task.json,'$.status')='VERIFYING' ORDER BY task.id`,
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
