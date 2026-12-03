import type { ContextJob } from '../../contracts/src/context-management.js';
import type { DocumentReading } from '../../contracts/src/context-reading.js';
import type { ReadingPlan } from '../../contracts/src/reading-plan.js';
import type { Operation } from '../../contracts/src/index.js';
import type { Store } from '../../storage/src/index.js';

interface JsonRow {
  json: string;
}
export interface RuntimeSemanticIndex {
  id: string;
  status: string;
  blocks: number;
  indexedBytes: number;
  calls: string[];
  elapsedMs?: number;
}
function decode<T>(rows: unknown[]): T[] {
  return (rows as JsonRow[]).map((row) => JSON.parse(row.json) as T);
}

/** Complete current-run accounting; id windows preserve listRecords().slice(-N). */
export class RuntimeProjectionReads {
  constructor(private readonly store: Store) {}
  jobs(taskId: string, runId: string | null): ContextJob[] {
    return decode(
      this.store.db
        .prepare(
          `SELECT json FROM records
      INDEXED BY records_context_job_consumer_run WHERE kind='context-job'
      AND json_extract(json,'$.consumer.taskId')=?
      AND json_extract(json,'$.consumer.runId') IS ? ORDER BY id`,
        )
        .all(taskId, runId),
    );
  }
  operations(taskId: string, runId: string | null): Operation[] {
    return decode(
      this.store.db
        .prepare(
          `SELECT DISTINCT o.id,o.json FROM records j INDEXED BY records_context_job_consumer_run
      CROSS JOIN records e INDEXED BY records_model_context_job
      CROSS JOIN records o INDEXED BY records_operation_task_identity
      WHERE j.kind='context-job' AND json_extract(j.json,'$.consumer.taskId')=?
        AND json_extract(j.json,'$.consumer.runId') IS ?
        AND e.kind='model-execution'
        AND json_extract(e.json,'$.contextJobId')=json_extract(j.json,'$.id')
        AND o.kind='operation' AND json_extract(o.json,'$.taskId')=?
        AND json_extract(o.json,'$.id')=e.id ORDER BY o.id`,
        )
        .all(taskId, runId, taskId),
    );
  }
  reading(taskId: string, runId: string | null): DocumentReading[] {
    return decode<DocumentReading>(
      this.store.db
        .prepare(
          `SELECT json FROM records
      INDEXED BY records_context_reading_task_run WHERE kind='context-reading'
      AND json_extract(json,'$.taskId')=? AND json_extract(json,'$.runId') IS ?
      ORDER BY id DESC LIMIT 12`,
        )
        .all(taskId, runId),
    ).reverse();
  }
  plans(taskId: string, runId: string | null): ReadingPlan[] {
    return decode(
      this.store.db
        .prepare(
          `SELECT json FROM records
      INDEXED BY records_reading_plan_consumer_run WHERE kind='context-reading-plan'
      AND json_extract(json,'$.consumer.taskId')=?
      AND json_extract(json,'$.consumer.runId') IS ? ORDER BY id`,
        )
        .all(taskId, runId),
    );
  }
  semanticIndexes(operations: Operation[]): RuntimeSemanticIndex[] {
    if (!operations.length) return [];
    return decode<RuntimeSemanticIndex>(
      this.store.db
        .prepare(
          `WITH matching AS (
      SELECT DISTINCT c.index_record_id FROM json_each(?) ids
      JOIN runtime_semantic_calls c INDEXED BY runtime_semantic_calls_operation
        ON c.operation_id=ids.value WHERE ids.type='text'
      ) SELECT r.json FROM matching m JOIN records r
        ON r.kind='context-semantic-index' AND r.id=m.index_record_id
      ORDER BY r.id DESC LIMIT 8`,
        )
        .all(JSON.stringify(operations.map((o) => o.id))),
    ).reverse();
  }
  /** A shared semantic index may include costs from older runs/tasks. Preserve all. */
  costs(_operations: Operation[], indexes: RuntimeSemanticIndex[]): Map<string, number> {
    // Original accounting looks up call IDs by record key, not the JSON id.
    // Batch lookup also preserves imported records whose two identities differ.
    const costs = new Map<string, number>();
    const missing = [...new Set(indexes.flatMap((index) => index.calls))];
    if (missing.length) {
      for (const operation of this.store.db
        .prepare(
          `SELECT ids.value AS id,
        COALESCE(json_extract(r.json,'$.actualCost'),0) AS cost
        FROM json_each(?) ids JOIN records r ON r.kind='operation' AND r.id=ids.value
        WHERE ids.type='text' ORDER BY r.id`,
        )
        .all(JSON.stringify(missing)) as { id: string; cost: number }[])
        costs.set(operation.id, operation.cost);
    }
    return costs;
  }
}
