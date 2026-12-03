import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';

type Authority = Pick<
  UserTaskView['view']['task'],
  'id' | 'inputVersion' | 'contractVersion' | 'authorizationVersion' | 'ownerEpoch'
>;

/** Ordinary revision changes invalidate a read without retiring its authority. */
export function taskReadIdentity(task: Authority): string {
  return JSON.stringify([
    task.id,
    task.inputVersion,
    task.contractVersion,
    task.authorizationVersion,
    task.ownerEpoch,
  ]);
}
