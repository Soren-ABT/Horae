import { TaskSchema, type Task } from '../../packages/contracts/src/index.js';
import type { HumanReviewReceipt } from '../../packages/contracts/src/user-task.js';
import type { Store } from '../../packages/storage/src/index.js';

export function restoreAcceptedChat(
  store: Store,
  task: Task,
  candidate: { turnId: string; artifactHash: string },
) {
  const receipt: HumanReviewReceipt = {
    id: 'archived-review-' + task.id,
    taskId: task.id,
    decision: 'APPROVE',
    turnId: candidate.turnId,
    artifactHash: candidate.artifactHash,
    inputVersion: task.inputVersion,
    contractVersion: task.contractVersion,
    source: 'desktop-user',
    assurance: 'human-review-not-automated-proof',
    createdAt: task.updatedAt,
  };
  store.putRecord('human-review', receipt.id, receipt);
  store.putRecord('task', task.id, { ...task, status: 'ACCEPTED' });
}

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
