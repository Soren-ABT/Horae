import type { ContextJob } from '../../contracts/src/context-management.js';
import type { Store } from '../../storage/src/index.js';

interface JsonRow {
  json: string;
}

export function switchContextJobs(
  store: Store,
  taskId: string,
  operationId?: string,
): ContextJob[] {
  const condition =
    operationId === undefined
      ? "json_extract(json,'$.state') IN ('QUEUED','MODEL_READY')"
      : "json_extract(json,'$.operationId')=?";
  const rows = store.db
    .prepare(
      `SELECT json FROM records WHERE kind='context-job'
      AND json_extract(json,'$.consumer.taskId')=? AND ${condition} ORDER BY id`,
    )
    .all(...(operationId === undefined ? [taskId] : [taskId, operationId])) as JsonRow[];
  return rows.map((row) => JSON.parse(row.json) as ContextJob);
}

export function hasPendingRuntimeResults(store: Store, taskId: string): boolean {
  return !!store.db
    .prepare(
      `SELECT 1 FROM records AS t JOIN records AS o
        ON o.kind='operation' AND o.id=json_extract(t.json,'$.operationId')
      WHERE t.kind='cluster-turn' AND json_extract(t.json,'$.taskId')=?
        AND coalesce(json_extract(t.json,'$.observed'),0)=0
        AND json_extract(o.json,'$.taskId')=? AND json_extract(o.json,'$.status')='SUCCEEDED'
      UNION ALL SELECT 1 FROM records WHERE kind='context-job'
        AND json_extract(json,'$.consumer.taskId')=? AND json_extract(json,'$.state')='MODEL_RUNNING'
      LIMIT 1`,
    )
    .get(taskId, taskId, taskId);
}
