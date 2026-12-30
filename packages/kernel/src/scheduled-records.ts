import { createHash } from 'node:crypto';
import { HoraeError } from '../../contracts/src/index.js';
import type { Store } from '../../storage/src/index.js';
import type { UserRunRecord, UserTaskState } from '../../contracts/src/user-task.js';
import {
  ScheduledTaskSchema,
  ScheduledRunSchema,
  needsScheduledInput,
  type ScheduledRecoveryIssue,
  type ScheduledRun,
  type ScheduledRunPage,
  type ScheduledTask,
} from '../../contracts/src/scheduled-task.js';

export const SCHEDULED_TASK_KIND = 'scheduled-task';
export const SCHEDULED_RUN_KIND = 'scheduled-run';

/** Read-only quarantine: durable source rows stay untouched and remain diagnosable. */
export function scheduledRecoveryIssues(store: Store): ScheduledRecoveryIssue[] {
  const issues: ScheduledRecoveryIssue[] = [];
  for (const kind of ['scheduled-task', 'scheduled-run'] as const) {
    const rows = store.db
      .prepare('SELECT id, json FROM records WHERE kind = ? ORDER BY id')
      .iterate(kind) as Iterable<{ id: string; json: string }>;
    for (const row of rows) {
      const value: unknown = JSON.parse(row.json);
      const parsed = (
        kind === 'scheduled-task' ? ScheduledTaskSchema : ScheduledRunSchema
      ).safeParse(value);
      if (parsed.success && parsed.data.id === row.id) continue;
      const parent =
        kind === 'scheduled-task'
          ? row.id
          : typeof value === 'object' &&
              value !== null &&
              'scheduleId' in value &&
              typeof value.scheduleId === 'string'
            ? value.scheduleId
            : null;
      issues.push({
        recordKind: kind,
        recordId: row.id,
        scheduleId: parent,
        code: 'SCHEDULED_RECORD_UNREADABLE',
        sourceHash: createHash('sha256').update(row.json).digest('hex'),
      });
    }
  }
  return issues;
}

export function quarantinedSchedules(store: Store): { ids: Set<string>; unknownOwner: boolean } {
  const issues = scheduledRecoveryIssues(store);
  return {
    ids: new Set(issues.flatMap((issue) => (issue.scheduleId === null ? [] : [issue.scheduleId]))),
    unknownOwner: issues.some((issue) => issue.scheduleId === null),
  };
}

/** A corrupt execution record must not masquerade as deleted or absent. */
export function readScheduledTask(store: Store, id: string): ScheduledTask | null {
  const value = store.getRecord<unknown>(SCHEDULED_TASK_KIND, id);
  if (value === undefined) return null;
  const parsed = ScheduledTaskSchema.safeParse(value);
  if (parsed.success && parsed.data.id === id) return parsed.data;
  throw new HoraeError('SCHEDULED_RECORD_UNREADABLE', `Cannot read scheduled task ${id}`);
}

export function listScheduledTasks(store: Store, includeDeleted: boolean): ScheduledTask[] {
  const rows: ScheduledTask[] = [];
  for (const value of store.listRecords<unknown>(SCHEDULED_TASK_KIND)) {
    const parsed = ScheduledTaskSchema.safeParse(value);
    if (!parsed.success) continue;
    if (!includeDeleted && parsed.data.state === 'DELETED') continue;
    rows.push(parsed.data);
  }
  return rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** Runs the control plane still owes a dispatch (or an acknowledgement). */
export function pendingScheduledRuns(store: Store): ScheduledRun[] {
  const rows: ScheduledRun[] = [];
  const quarantine = quarantinedSchedules(store);
  if (quarantine.unknownOwner) return rows;
  for (const value of store.listRecords<unknown>(SCHEDULED_RUN_KIND)) {
    const parsed = ScheduledRunSchema.safeParse(value);
    if (!parsed.success) continue;
    if (
      !quarantine.ids.has(parsed.data.scheduleId) &&
      (parsed.data.status === 'PENDING' || parsed.data.status === 'DISPATCHED')
    )
      rows.push(parsed.data);
  }
  return rows.sort((a, b) => a.scheduledFor.localeCompare(b.scheduledFor));
}

export function readScheduledRun(store: Store, id: string): ScheduledRun | null {
  const value = store.getRecord<unknown>(SCHEDULED_RUN_KIND, id);
  if (value === undefined) return null;
  const parsed = ScheduledRunSchema.safeParse(value);
  if (parsed.success && parsed.data.id === id) return parsed.data;
  throw new HoraeError('SCHEDULED_RECORD_UNREADABLE', `Cannot read scheduled run ${id}`);
}

export function requireRetryableScheduledRun(
  store: Store,
  scheduleId: string,
  runId: string,
  missed: boolean,
) {
  const run = readScheduledRun(store, runId);
  if (
    run?.scheduleId !== scheduleId ||
    (missed
      ? run.status !== 'MISSED'
      : run.status !== 'BLOCKED' || !needsScheduledInput(run.errorCode))
  )
    throw new HoraeError(
      'SCHEDULED_RETRY_INVALID',
      'Choose a retryable occurrence from this schedule',
    );
}

export function listScheduledRuns(store: Store, scheduleId: string): ScheduledRun[] {
  const rows: ScheduledRun[] = [];
  for (const value of store.listRecords<unknown>(SCHEDULED_RUN_KIND)) {
    const parsed = ScheduledRunSchema.safeParse(value);
    if (!parsed.success || parsed.data.scheduleId !== scheduleId) continue;
    rows.push(parsed.data);
  }
  return rows.sort((a, b) => b.scheduledFor.localeCompare(a.scheduledFor));
}

export function scheduledApprovalPending(store: Store, runId: string | null): boolean {
  if (!runId) return false;
  const run = store.getRecord<UserRunRecord>('user-run', runId);
  return (
    run?.state === 'PAUSED' &&
    (run.reason === 'WAITING_APPROVAL' || run.reason === 'APPROVAL_REQUIRED') &&
    store.getRecord<UserTaskState>('user-state', run.taskId)?.runId === runId
  );
}

export function scheduledApprovalRequired(): HoraeError {
  return new HoraeError('SCHEDULED_APPROVAL_PENDING', '请先处理原会话的审批，再恢复定时任务。');
}

export function assertScheduledCanResume(store: Store, task: ScheduledTask) {
  if (task.state !== 'PAUSED' && task.state !== 'BLOCKED')
    throw new HoraeError('SCHEDULED_STATE_INVALID', 'Only a paused schedule can resume');
  if (task.pauseReason === 'WAITING_APPROVAL' && scheduledApprovalPending(store, task.lastRunId))
    throw scheduledApprovalRequired();
}

export function scheduledRunPage(
  store: Store,
  input: { scheduleId: string; limit: number; cursor?: string | undefined },
): ScheduledRunPage {
  const rows = listScheduledRuns(store, input.scheduleId);
  const start = input.cursor ? rows.findIndex((run) => run.id === input.cursor) + 1 : 0;
  const items = rows.slice(start, start + input.limit).map((run) => ({
    ...run,
    approvalPending:
      run.errorCode === 'WAITING_APPROVAL' && scheduledApprovalPending(store, run.runId),
  }));
  return {
    items,
    total: rows.length,
    nextCursor: start + items.length < rows.length ? (items.at(-1)?.id ?? null) : null,
  };
}
