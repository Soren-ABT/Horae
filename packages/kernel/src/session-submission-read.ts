import { HoraeError } from '../../contracts/src/index.js';
import {
  sessionSubmissionFromReceipt,
  type SessionSubmission,
} from '../../contracts/src/session-api.js';
import { GetUserSubmissionInputSchema, type UserTaskState } from '../../contracts/src/user-task.js';
import type { Store } from '../../storage/src/index.js';
import { findTaskRun } from './task-run-record.js';
import { findUserSession } from './session-records.js';
import type { UserInboxRecord } from './user-inbox.js';

/** A polling client needs one receipt and its current barrier, independent of task-history size. */
export function readSessionSubmission(
  store: Pick<Store, 'getRecord' | 'db'>,
  input: unknown,
): SessionSubmission | null {
  const { taskId, submissionId } = GetUserSubmissionInputSchema.parse(input);
  return store.db
    .transaction(() => {
      const record = store.getRecord<UserInboxRecord>('user-inbox', submissionId);
      if (
        !record ||
        record.receipt.taskId !== taskId ||
        record.receipt.submissionId !== submissionId
      )
        return null;
      const session = findUserSession(store, taskId);
      if (!session) return null;
      const receipt = sessionSubmissionFromReceipt(record.receipt);
      if (receipt.runId && !findTaskRun(store, taskId, receipt.runId))
        throw new HoraeError(
          'SUBMISSION_RUN_UNAVAILABLE',
          'The applied run is unavailable in this session.',
        );
      if (receipt.status !== 'RECEIVED' && receipt.status !== 'QUEUED') return receipt;
      const runId = store.getRecord<UserTaskState>('user-state', taskId)?.runId;
      const run = runId ? findTaskRun(store, taskId, runId) : undefined;
      receipt.waitingFor = null;
      if (session.task.stopReason === 'UNKNOWN_EFFECT_OR_BILL')
        receipt.waitingFor = 'RECONCILIATION';
      else if (run?.reason === 'WAITING_APPROVAL' || run?.reason === 'APPROVAL_REQUIRED')
        receipt.waitingFor = 'APPROVAL';
      else if (
        record.receipt.intent === 'QUEUE' &&
        (run?.state === 'PAUSED' || (run?.state === 'STOPPED' && run.reason === 'USER_INTERRUPTED'))
      )
        receipt.waitingFor = 'RESUME';
      return receipt;
    })
    .deferred();
}
