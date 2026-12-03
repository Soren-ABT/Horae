import { TaskSchema, type Task } from '../../packages/contracts/src/index.js';
import type { Store } from '../../packages/storage/src/index.js';

/**
 * Test-only persisted snapshot restore. This is not a current user-create/migrate writer.
 * Only restores the legacy mode discriminator; original artifacts, receipts, versions,
 * grants, runs and ledger records are deliberately left byte-for-byte unchanged.
 */
export function restoreLegacyReasoningMode(store: Store, taskId: string): Task {
  if (!store.getRecord('user-root', taskId)) throw new Error('TEST_USER_ROOT_REQUIRED');
  const task = TaskSchema.parse(store.getRecord('task', taskId));
  const restored = TaskSchema.parse({ ...task, mode: 'reasoning' });
  store.putRecord('task', taskId, restored);
  return restored;
}
