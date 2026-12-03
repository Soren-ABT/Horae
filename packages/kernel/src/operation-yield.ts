import type { Operation } from '../../contracts/src/index.js';
import type { Store } from '../../storage/src/index.js';

/** The caller owns the transaction that also returns the turn or scope allocation. */
export function cancelAdmittedOperation(
  store: Pick<Store, 'putRecord'>,
  taskId: string,
  op: Operation,
) {
  if (op.taskId !== taskId || op.status !== 'ADMITTED') return false;
  op.status = 'CANCELLED';
  op.actualCost = 0;
  store.putRecord('operation', op.id, op);
  store.putRecord('outbox', op.id, { operationId: op.id, taskId, status: 'CANCELLED' });
  return true;
}
