import type { Store } from '../../storage/src/index.js';
import type { Task } from '../../contracts/src/index.js';
import { IdentifierSchema } from '../../contracts/src/index.js';
import { z } from 'zod';

const preserveInput = z.strictObject({ preservedTaskIds: z.array(IdentifierSchema) }).optional();

function ids(store: Store, sql: string): string[] {
  const result: string[] = [];
  for (const row of store.db.prepare(sql).iterate() as Iterable<{ json: string }>)
    result.push((JSON.parse(row.json) as { id: string }).id);
  return result;
}

/** Shutdown must not require reading completed deliveries or their artifacts. */
export function readStopState(
  store: Store,
  owner: { id: string; epoch: number },
  releasedNetworkIds: () => string[],
  raw?: unknown,
) {
  const preserved = new Set(preserveInput.parse(raw)?.preservedTaskIds ?? []);
  return store.transaction(() => {
    store.assertOwner(owner.id, owner.epoch, Date.now());
    const tasks: Array<Pick<Task, 'id' | 'status'>> = [];
    for (const row of store.db
      .prepare("SELECT json FROM records WHERE kind='task' ORDER BY id")
      .iterate() as Iterable<{ json: string }>) {
      const { id, status } = JSON.parse(row.json) as Task;
      tasks.push({ id, status });
    }
    return {
      tasks,
      unresolvedOperationIds: (
        store.db
          .prepare(
            `SELECT json FROM records INDEXED BY records_stop_operations WHERE kind='operation'
          AND json_extract(json,'$.status') IN ('ADMITTED','DISPATCHED','UNKNOWN') ORDER BY id`,
          )
          .all() as Array<{ json: string }>
      )
        .flatMap(({ json }) => {
          const { id, taskId, status } = JSON.parse(json) as {
            id: string;
            taskId: string;
            status: string;
          };
          return status === 'ADMITTED' && preserved.has(taskId) ? [] : [id];
        })
        .concat(
          ids(
            store,
            `SELECT json FROM records INDEXED BY records_stop_executions WHERE kind='execution-job'
              AND json_extract(json,'$.state') IS NOT 'CLEANED' ORDER BY id`,
          ),
          releasedNetworkIds(),
        ),
    };
  });
}
