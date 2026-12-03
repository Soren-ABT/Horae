import type { Operation } from '../../contracts/src/index.js';
import type { UserTurnRecord } from '../../contracts/src/user-task.js';
import type { Store } from './store.js';

const unitTurns = `kind='user-turn' AND json_extract(json,'$.taskId')=?
  AND json_extract(json,'$.reasoning.workUnitId')=?`;
const advisoryTurns = `kind='user-turn' AND json_extract(json,'$.taskId')=?
  AND json_extract(json,'$.reasoningAdvisory.triggerId')=?`;

function turnPredicate(taskId: string, workUnitId: string, triggerId?: string) {
  return triggerId
    ? {
        where: `(${unitTurns}) OR (${advisoryTurns})`,
        args: [taskId, workUnitId, taskId, triggerId],
      }
    : { where: unitTurns, args: [taskId, workUnitId] };
}

export function reasoningTurns(
  store: Pick<Store, 'db'>,
  taskId: string,
  workUnitId: string,
  triggerId?: string,
) {
  const { where, args } = turnPredicate(taskId, workUnitId, triggerId);
  return store.db
    .prepare<string[], { json: string }>(`SELECT json FROM records WHERE ${where} ORDER BY id`)
    .all(...args)
    .map(({ json }) => JSON.parse(json) as UserTurnRecord);
}

export function reasoningOperations(
  store: Pick<Store, 'db'>,
  taskId: string,
  workUnitId: string,
  triggerId?: string,
) {
  const { where, args } = turnPredicate(taskId, workUnitId, triggerId);
  return store.db
    .prepare<string[], { json: string }>(
      `SELECT json FROM records WHERE kind='operation' AND json_extract(json,'$.taskId')=?
     AND id IN (SELECT json_extract(json,'$.operationId') FROM records WHERE ${where}) ORDER BY id`,
    )
    .all(taskId, ...args)
    .map(({ json }) => JSON.parse(json) as Operation);
}
