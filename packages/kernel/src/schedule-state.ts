import { HoraeError } from '../../contracts/src/index.js';
import {
  SCHEDULE_POLICY_VERSION,
  ScheduleSchema,
  type Schedule,
  type ScheduleState,
} from '../../contracts/src/schedule.js';
import type { Store } from '../../storage/src/index.js';

export const SCHEDULE_KIND = 'schedule';
const MINUTE = 60_000;

export function readSchedule(store: Store, taskId: string): Schedule | null {
  const value = store.getRecord<unknown>(SCHEDULE_KIND, taskId);
  return value === undefined ? null : ScheduleSchema.parse(value);
}

function write(store: Store, schedule: Schedule): Schedule {
  const parsed = ScheduleSchema.parse(schedule);
  store.putRecord(SCHEDULE_KIND, parsed.taskId, parsed);
  return parsed;
}

export function createSchedule(
  store: Store,
  input: { taskId: string; intervalMinutes: number; maxRuns: number; authorizationVersion: number },
  now: Date,
): Schedule {
  const existing = readSchedule(store, input.taskId);
  if (existing && existing.state !== 'CANCELLED' && existing.state !== 'EXHAUSTED')
    throw new HoraeError('SCHEDULE_EXISTS', 'A schedule is already active for this task');
  const at = now.toISOString();
  return write(store, {
    id: `schedule-${input.taskId}`,
    taskId: input.taskId,
    intervalMinutes: input.intervalMinutes,
    maxRuns: input.maxRuns,
    runsUsed: 0,
    nextAt: new Date(now.getTime() + input.intervalMinutes * MINUTE).toISOString(),
    state: 'ACTIVE',
    authorizationVersion: input.authorizationVersion,
    createdAt: at,
    updatedAt: at,
    reason: null,
    policyVersion: SCHEDULE_POLICY_VERSION,
  });
}

export function transitionSchedule(
  store: Store,
  taskId: string,
  state: ScheduleState,
  reason: string | null,
  now: Date,
): Schedule {
  const current = readSchedule(store, taskId);
  if (!current) throw new HoraeError('SCHEDULE_NOT_FOUND', 'No schedule exists for this task');
  return write(store, { ...current, state, reason, updatedAt: now.toISOString() });
}

/** Consumes one run; the schedule exhausts itself when the allowance ends. */
export function advanceSchedule(store: Store, taskId: string, now: Date): Schedule {
  const current = readSchedule(store, taskId);
  if (!current) throw new HoraeError('SCHEDULE_NOT_FOUND', 'No schedule exists for this task');
  if (current.state !== 'ACTIVE')
    throw new HoraeError('SCHEDULE_NOT_ACTIVE', 'Schedule is not active');
  const runsUsed = current.runsUsed + 1;
  const exhausted = runsUsed >= current.maxRuns;
  return write(store, {
    ...current,
    runsUsed,
    state: exhausted ? 'EXHAUSTED' : 'ACTIVE',
    nextAt: exhausted
      ? current.nextAt
      : new Date(now.getTime() + current.intervalMinutes * MINUTE).toISOString(),
    updatedAt: now.toISOString(),
    reason: exhausted ? 'RUN_LIMIT_REACHED' : null,
  });
}

/** Schedules whose next run is due and that still hold a usable authorization. */
export function dueSchedules(store: Store, now: Date, currentVersion: number): Schedule[] {
  return store
    .listRecords<unknown>(SCHEDULE_KIND)
    .map((value) => ScheduleSchema.parse(value))
    .filter((schedule) => {
      if (schedule.state !== 'ACTIVE') return false;
      if (schedule.authorizationVersion !== currentVersion) return false;
      return Date.parse(schedule.nextAt) <= now.getTime();
    });
}
export interface ScheduleWake {
  taskId: string;
  scheduleId: string;
  runsUsed: number;
}

/**
 * One scheduler tick. A due schedule whose task authorization changed is
 * paused instead of fired, so a schedule can never outlive the grant it was
 * created under.
 */
export function tickSchedules(
  store: Store,
  now: Date,
  versionOf: (taskId: string) => number | null,
): { wakes: ScheduleWake[]; paused: string[] } {
  return store.transaction(() => {
    const wakes: ScheduleWake[] = [];
    const paused: string[] = [];
    for (const row of store.listRecords<unknown>(SCHEDULE_KIND)) {
      const schedule = ScheduleSchema.parse(row);
      if (schedule.state !== 'ACTIVE') continue;
      if (Date.parse(schedule.nextAt) > now.getTime()) continue;
      const version = versionOf(schedule.taskId);
      if (version === null || version !== schedule.authorizationVersion) {
        transitionSchedule(store, schedule.taskId, 'PAUSED', 'AUTHORIZATION_CHANGED', now);
        paused.push(schedule.taskId);
        continue;
      }
      const advanced = advanceSchedule(store, schedule.taskId, now);
      wakes.push({
        taskId: advanced.taskId,
        scheduleId: advanced.id,
        runsUsed: advanced.runsUsed,
      });
    }
    return { wakes, paused };
  });
}
