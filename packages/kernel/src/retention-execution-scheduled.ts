import { z } from 'zod';
import {
  ScheduledTaskSchema,
  ScheduledRunSchema,
  ScheduledFailureSchema,
  ScheduledTaskViewSchema,
} from '../../contracts/src/scheduled-task.js';
import { ScheduleSchema } from '../../contracts/src/schedule.js';
import { Count, Id, Text, link, result } from './retention-execution-types.js';

const Slot = z.strictObject({
  id: Id,
  scheduleId: Id,
  scheduledFor: Text,
  dayKey: Text,
  chargedAt: Text,
});
export function scheduledRecordRetentionPolicy(kind: string, _id: string, raw: unknown) {
  switch (kind) {
    case 'schedule': {
      const value = ScheduleSchema.parse(raw);
      return result([], [], link('task', value.taskId, 'taskId'));
    }
    case 'scheduled-task': {
      const value = ScheduledTaskSchema.parse(raw);
      return result(
        [],
        [],
        [
          ...link('task', value.threadTaskId, 'threadTaskId'),
          ...link('user-run', value.lastRunId, 'lastRunId'),
        ],
      ); // capabilityHash is an intent/capability digest, never published as an artifact.
    }
    case 'scheduled-run': {
      const value = ScheduledRunSchema.parse(raw);
      return result(
        [],
        ['CLAIMED', 'RUNNING'].includes(value.status)
          ? ['UNSETTLED_SCHEDULED_RUN:' + value.status]
          : [],
        [
          ...link('scheduled-task', value.scheduleId, 'scheduleId'),
          ...link('scheduled-run', value.retryOf, 'retryOf'),
          ...link('task', value.taskId, 'taskId'),
          ...link('user-run', value.runId, 'runId'),
        ],
      );
    }
    case 'scheduled-slot':
      Slot.parse(raw);
      return result();
    case 'scheduled-slot-day':
      z.strictObject({ dayKey: Text, count: Count, updatedAt: Text }).parse(raw);
      return result();
    case 'scheduled-failure': {
      const value = ScheduledFailureSchema.parse(raw);
      return result([], [], link('scheduled-run', value.runId, 'runId')); // signature is a digest, not an object address.
    }
    default:
      return undefined;
  }
}
export function scheduledReceiptValueRetentionPolicy(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (value.policyVersion === 'scheduled-task-v1') {
    (Object.hasOwn(value, 'group') ? ScheduledTaskViewSchema : ScheduledTaskSchema).parse(raw);
    return result();
  }
  if (value.policyVersion === 'schedule-v1') {
    ScheduleSchema.parse(raw);
    return result();
  }
  return undefined;
}
