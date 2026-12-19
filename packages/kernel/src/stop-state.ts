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
    const tasks = store.db
      .prepare<
        [],
        Pick<Task, 'id' | 'status'> & {
          idleChat: number;
          chatId: string | null;
          runId: string | null;
          ownerEpoch: number;
        }
      >(
        `SELECT t.id, json_extract(t.json,'$.status') status, s.id chatId,
        json_extract(s.json,'$.runId') runId, json_extract(t.json,'$.ownerEpoch') ownerEpoch,
        (s.id IS NOT NULL AND (json_extract(s.json,'$.runId') IS NULL OR json_extract(r.json,'$.state') IN ('STOPPED','PAUSED'))
         AND NOT EXISTS (SELECT 1 FROM records op INDEXED BY records_stop_operations WHERE op.kind='operation'
           AND json_extract(op.json,'$.status') IN ('ADMITTED','DISPATCHED','UNKNOWN')
           AND json_extract(op.json,'$.status')!='UNKNOWN' AND json_extract(op.json,'$.taskId')=t.id)
         AND NOT EXISTS (SELECT 1 FROM records j INDEXED BY records_stop_executions WHERE j.kind='execution-job'
           AND json_extract(j.json,'$.taskId')=t.id AND json_extract(j.json,'$.state') IS NOT 'CLEANED')) idleChat
       FROM records t LEFT JOIN records s ON s.kind='user-state' AND s.id=t.id
       LEFT JOIN records r ON r.kind='user-run' AND r.id=json_extract(s.json,'$.runId')
       WHERE t.kind='task' ORDER BY t.id`,
      )
      .all()
      .map(({ id, status, idleChat, chatId, runId, ownerEpoch }) => ({
        id,
        status,
        ...(idleChat ? { idleUserChat: true as const } : {}),
        ...(!idleChat && chatId && { chat: { runId, ownerEpoch } }),
      }));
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
