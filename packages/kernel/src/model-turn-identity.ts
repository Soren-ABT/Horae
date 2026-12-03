import { createHash } from 'node:crypto';
import { canonicalJson, type Task } from '../../contracts/src/index.js';

/** Stable ledger identity shared by turn preparation, dispatch and recovery. */
export function modelTurnOperationId(
  task: Pick<Task, 'id' | 'inputVersion' | 'contractVersion'>,
  turnKey = 'initial',
): string {
  const identity = {
    taskId: task.id,
    inputVersion: task.inputVersion,
    contractVersion: task.contractVersion,
    turnKey,
  };
  return 'model-' + createHash('sha256').update(canonicalJson(identity)).digest('hex');
}
