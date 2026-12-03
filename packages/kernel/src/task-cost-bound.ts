import type { Store } from '../../storage/src/index.js';
import {
  OPERATION_COST_EXCEEDED,
  MODEL_TOKEN_CEILING_EXCEEDED,
} from '../../storage/src/task-read-indexes.js';

/** Transactional partial indexes cover all violations; no historical result bodies are decoded. */
export function taskCostBoundViolated(source: Pick<Store, 'db'>, taskId: string): boolean {
  const operationExceeded = source.db
    .prepare(
      `SELECT 1 FROM records INDEXED BY records_operation_cost_bound
      WHERE kind='operation' AND json_extract(json,'$.taskId')=?
        AND ${OPERATION_COST_EXCEEDED}=1 LIMIT 1`,
    )
    .get(taskId);
  if (operationExceeded) return true;
  return !!source.db
    .prepare(
      `SELECT 1 FROM records o INDEXED BY records_operation_task_identity
    CROSS JOIN records r INDEXED BY records_model_token_ceiling
    WHERE r.kind='model-result' AND ${MODEL_TOKEN_CEILING_EXCEEDED.replaceAll('json,', 'r.json,')}=1
      AND o.kind='operation' AND json_extract(o.json,'$.taskId')=?
      AND json_extract(o.json,'$.id')=r.id LIMIT 1`,
    )
    .get(taskId);
}
