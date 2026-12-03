import {
  ScheduledNoticeSchema,
  type ScheduledFailure,
  type ScheduledRun,
  type ScheduledTask,
} from '../../contracts/src/scheduled-task.js';
import type { Store } from '../../storage/src/index.js';

export function recordScheduledNotice(
  store: Store,
  task: ScheduledTask,
  run: ScheduledRun,
  failure?: ScheduledFailure,
): void {
  if (failure && (failure.state !== 'UNACKED' || failure.occurrences !== 1)) return;
  if (task.notifyPolicy === 'FAILED_ONLY' && run.status !== 'FAILED') return;
  if (
    task.notifyPolicy === 'IMPORTANT' &&
    !['FAILED', 'BLOCKED', 'MISSED', 'NOTIFIED'].includes(run.status)
  )
    return;
  const notice = ScheduledNoticeSchema.safeParse({
    scheduleId: task.id,
    runId: run.id,
    title: task.title,
    status: run.status,
  });
  if (notice.success)
    store.appendEvent({ taskId: null, type: 'ScheduledNotice', payload: notice.data });
}
