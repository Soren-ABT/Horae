import { findTaskRun } from './task-run-record.js';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  SCHEDULED_LIMITS,
  ScheduledFailureSchema,
  ScheduledRunSchema,
  ScheduledTaskSchema,
  type RunScheduledTaskInput,
  type ScheduledFailure,
  type ScheduledGroup,
  type ScheduledNotify,
  type ScheduledRecurrence,
  type ScheduledRun,
  type ScheduledRunStatus,
  type ScheduledState,
  type ScheduledTask,
  type ScheduledTaskView,
  needsScheduledInput,
  type ScheduledTemplate,
} from '../../contracts/src/scheduled-task.js';
import type { Store } from '../../storage/src/index.js';
import { recordScheduledNotice } from './scheduled-notices.js';
import {
  SCHEDULED_TASK_KIND,
  SCHEDULED_RUN_KIND,
  listScheduledTasks,
  quarantinedSchedules,
  readScheduledRun,
  readScheduledTask,
  requireRetryableScheduledRun,
  assertScheduledCanResume,
  scheduledApprovalRequired,
} from './scheduled-records.js';
import {
  advancePast,
  assertTimeZone,
  firstOccurrenceAfter,
  graceMs,
  localDateString,
  nextAfter,
} from './recurrence.js';

export {
  SCHEDULED_TASK_KIND,
  SCHEDULED_RUN_KIND,
  listScheduledTasks,
  listScheduledRuns,
  pendingScheduledRuns,
  readScheduledRun,
  readScheduledTask,
} from './scheduled-records.js';
export const SCHEDULED_SLOT_KIND = 'scheduled-slot';
export const SCHEDULED_SLOT_DAY_KIND = 'scheduled-slot-day';
export const SCHEDULED_FAILURE_KIND = 'scheduled-failure';

/** Matches the contract ceiling so accumulation never fails a parse. */
const MISSED_COUNT_CEILING = 1_000_000;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/**
 * A dormancy episode may catch up once, and only while the newest missed
 * occurrence is this fresh. Older than that, a reminder has lost its context and
 * firing it would be noise, so the episode is recorded as missed instead.
 */
export const CATCH_UP_HORIZON_MS = 24 * HOUR;
/** A dispatch later than this is already a catch-up, not a punctual run. */
const PUNCTUAL_GRACE_MS = 60_000;

export function withAnchor(
  recurrence: ScheduledRecurrence,
  timeZone: string,
  now: Date,
): ScheduledRecurrence {
  if (recurrence.kind !== 'custom') return recurrence;
  const anchorDate = recurrence.anchorDate ?? localDateString(now.getTime(), timeZone);
  const anchorAt =
    recurrence.unit === 'hour' ? (recurrence.anchorAt ?? now.toISOString()) : recurrence.anchorAt;
  return { ...recurrence, anchorDate, ...(anchorAt === undefined ? {} : { anchorAt }) };
}

export function scheduledRunId(scheduleId: string, scheduledForMs: number): string {
  return 'run-' + scheduleId + '-' + scheduledForMs;
}

export function groupOf(state: ScheduledState): ScheduledGroup {
  if (state === 'ACTIVE') return 'running';
  if (state === 'PAUSED' || state === 'BLOCKED') return 'paused';
  return 'done';
}

export function viewOf(task: ScheduledTask): ScheduledTaskView {
  return {
    ...task,
    group:
      task.state === 'COMPLETED' && task.lastStatus === 'BLOCKED' ? 'paused' : groupOf(task.state),
    canResume: task.state === 'PAUSED' || task.state === 'BLOCKED',
    canRunNow: task.state === 'ACTIVE' || task.state === 'PAUSED' || task.state === 'BLOCKED',
  };
}

function write(store: Store, task: ScheduledTask): ScheduledTask {
  const parsed = ScheduledTaskSchema.parse(task);
  store.putRecord(SCHEDULED_TASK_KIND, parsed.id, parsed);
  return parsed;
}

function writeRun(store: Store, run: ScheduledRun): ScheduledRun {
  const parsed = ScheduledRunSchema.parse(run);
  store.putRecord(SCHEDULED_RUN_KIND, parsed.id, parsed);
  return parsed;
}

function requireTask(store: Store, id: string): ScheduledTask {
  const task = readScheduledTask(store, id);
  if (!task) throw new HoraeError('SCHEDULED_NOT_FOUND', 'No scheduled task exists');
  return task;
}

function fence(task: ScheduledTask, expectedRevision: number): void {
  if (task.revision !== expectedRevision)
    throw new HoraeError('SCHEDULED_CONFLICT', 'Scheduled task revision changed');
}

function editable(task: ScheduledTask): void {
  if (task.state === 'DELETED')
    throw new HoraeError('SCHEDULED_DELETED', 'Scheduled task is in the trash');
}

export interface CreateScheduledTaskState {
  id?: string;
  title: string;
  instruction: string;
  recurrence: ScheduledRecurrence;
  timeZone: string;
  template: ScheduledTemplate;
  capabilityHash: string;
  notifyPolicy: ScheduledNotify;
  newConversationPerRun: boolean;
  runOnDevice: boolean;
  intensity: ScheduledTask['intensity'];
  maxRuns: number | null;
  origin: ScheduledTask['origin'];
}

export function createScheduledTask(
  store: Store,
  input: CreateScheduledTaskState,
  now: Date,
): ScheduledTask {
  assertTimeZone(input.timeZone);
  const active = listScheduledTasks(store, false);
  if (active.length >= SCHEDULED_LIMITS.maxSchedules)
    throw new HoraeError('SCHEDULED_LIMIT', 'Too many scheduled tasks');
  const recurrence = withAnchor(input.recurrence, input.timeZone, now);
  const next = firstOccurrenceAfter(recurrence, input.timeZone, now.getTime());
  const at = now.toISOString();
  const task: ScheduledTask = {
    id: input.id ?? 'sched-' + randomUUID(),
    revision: 1,
    title: input.title,
    instruction: input.instruction,
    recurrence,
    timeZone: input.timeZone,
    state: 'ACTIVE',
    nextAt: next === null ? null : new Date(next).toISOString(),
    nextAtMs: next,
    lastRunAt: null,
    lastRunId: null,
    lastStatus: null,
    lastDelivery: null,
    scheduledRunCount: 0,
    runCount: 0,
    maxRuns: input.maxRuns,
    pauseReason: null,
    failureStreak: 0,
    missedCount: 0,
    lastMissedCount: 0,
    notifyPolicy: input.notifyPolicy,
    newConversationPerRun: input.newConversationPerRun,
    threadTaskId: null,
    runOnDevice: input.runOnDevice,
    intensity: input.intensity,
    template: input.template,
    capabilityHash: input.capabilityHash,
    origin: input.origin,
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
    policyVersion: 'scheduled-task-v1',
  };
  return write(store, task);
}

export interface UpdateScheduledTaskState {
  id: string;
  expectedRevision: number;
  title?: string | undefined;
  instruction?: string | undefined;
  recurrence?: ScheduledRecurrence | undefined;
  timeZone?: string | undefined;
  template?: ScheduledTemplate | undefined;
  notifyPolicy?: ScheduledNotify | undefined;
  newConversationPerRun?: boolean | undefined;
  runOnDevice?: boolean | undefined;
  intensity?: ScheduledTask['intensity'] | undefined;
  maxRuns?: number | null | undefined;
  threadTaskId?: string | null | undefined;
  resumeAfterUpdate?: true | undefined;
}

export function updateScheduledTask(
  store: Store,
  input: UpdateScheduledTaskState,
  now: Date,
): ScheduledTask {
  const task = requireTask(store, input.id);
  editable(task);
  fence(task, input.expectedRevision);
  if (input.resumeAfterUpdate) assertScheduledCanResume(store, task);
  const next: ScheduledTask = {
    ...task,
    ...(input.resumeAfterUpdate ? { state: 'ACTIVE', pauseReason: null } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.recurrence !== undefined
      ? { recurrence: withAnchor(input.recurrence, input.timeZone ?? task.timeZone, now) }
      : {}),
    ...(input.instruction !== undefined ? { instruction: input.instruction } : {}),
    ...(input.timeZone !== undefined ? { timeZone: input.timeZone } : {}),
    ...(input.template !== undefined ? { template: input.template } : {}),
    ...(input.notifyPolicy !== undefined ? { notifyPolicy: input.notifyPolicy } : {}),
    ...(input.newConversationPerRun !== undefined
      ? { newConversationPerRun: input.newConversationPerRun }
      : {}),
    ...(input.runOnDevice !== undefined ? { runOnDevice: input.runOnDevice } : {}),
    ...(input.intensity !== undefined ? { intensity: input.intensity } : {}),
    ...(input.maxRuns !== undefined ? { maxRuns: input.maxRuns } : {}),
    ...(input.threadTaskId !== undefined ? { threadTaskId: input.threadTaskId } : {}),
    revision: task.revision + 1,
    updatedAt: now.toISOString(),
  };
  assertTimeZone(next.timeZone);
  if (next.state === 'ACTIVE') {
    const at = firstOccurrenceAfter(next.recurrence, next.timeZone, now.getTime());
    next.nextAt = at === null ? null : new Date(at).toISOString();
    next.nextAtMs = at;
    if (at === null) next.state = 'COMPLETED';
  }
  return write(store, next);
}

export function pauseScheduledTask(
  store: Store,
  input: { id: string; expectedRevision: number; reason?: string },
  now: Date,
): ScheduledTask {
  const task = requireTask(store, input.id);
  editable(task);
  fence(task, input.expectedRevision);
  if (task.state !== 'ACTIVE')
    throw new HoraeError('SCHEDULED_STATE_INVALID', 'Only an active schedule can pause');
  return write(store, {
    ...task,
    state: 'PAUSED',
    nextAt: null,
    nextAtMs: null,
    pauseReason: input.reason ?? 'USER_PAUSED',
    revision: task.revision + 1,
    updatedAt: now.toISOString(),
  });
}

export function resumeScheduledTask(
  store: Store,
  input: { id: string; expectedRevision: number },
  now: Date,
): ScheduledTask {
  const task = requireTask(store, input.id);
  editable(task);
  fence(task, input.expectedRevision);
  assertScheduledCanResume(store, task);
  const at = firstOccurrenceAfter(task.recurrence, task.timeZone, now.getTime());
  return write(store, {
    ...task,
    state: 'ACTIVE',
    nextAt: at === null ? null : new Date(at).toISOString(),
    nextAtMs: at,
    pauseReason: null,
    revision: task.revision + 1,
    updatedAt: now.toISOString(),
  });
}

export function deleteScheduledTask(
  store: Store,
  input: { id: string; expectedRevision: number },
  now: Date,
): ScheduledTask {
  const task = requireTask(store, input.id);
  fence(task, input.expectedRevision);
  if (task.state === 'DELETED') return task;
  return write(store, {
    ...task,
    state: 'DELETED',
    nextAt: null,
    nextAtMs: null,
    deletedAt: now.toISOString(),
    revision: task.revision + 1,
    updatedAt: now.toISOString(),
  });
}

export function restoreScheduledTask(
  store: Store,
  input: { id: string; expectedRevision: number },
  now: Date,
): ScheduledTask {
  const task = requireTask(store, input.id);
  fence(task, input.expectedRevision);
  if (task.state !== 'DELETED')
    throw new HoraeError('SCHEDULED_STATE_INVALID', 'Only a deleted schedule can restore');
  return write(store, {
    ...task,
    state: 'PAUSED',
    nextAt: null,
    nextAtMs: null,
    deletedAt: null,
    pauseReason: 'USER_PAUSED',
    revision: task.revision + 1,
    updatedAt: now.toISOString(),
  });
}

export function runScheduledTaskNow(
  store: Store,
  input: RunScheduledTaskInput,
  now: Date,
  requested?: (run: ScheduledRun) => void,
): ScheduledRun {
  const task = requireTask(store, input.id);
  const retryOf = input.missedRunId ?? input.retryRunId;
  const id =
    'run-manual-' +
    createHash('sha256')
      .update(canonicalJson([task.id, input.requestId]))
      .digest('hex');
  const existing = readScheduledRun(store, id);
  if (existing) {
    if (existing.retryOf !== retryOf)
      throw new HoraeError('ID_CONFLICT', 'This request already targets a different occurrence');
    return existing;
  }
  if (task.state === 'DELETED' || (task.state === 'COMPLETED' && !retryOf))
    throw new HoraeError('SCHEDULED_STATE_INVALID', 'This schedule cannot run now');
  if (task.pauseReason === 'WAITING_APPROVAL') throw scheduledApprovalRequired();
  if (retryOf) requireRetryableScheduledRun(store, task.id, retryOf, !!input.missedRunId);
  const at = now.toISOString();
  const run = writeRun(store, {
    id,
    scheduleId: task.id,
    scheduledFor: at,
    ...(retryOf ? { retryOf } : {}),
    trigger: 'MANUAL',
    status: 'PENDING',
    attempt: 0,
    taskId: null,
    runId: null,
    claimedAt: null,
    startedAt: null,
    finishedAt: null,
    errorCode: null,
    errorMessage: null,
    summary: null,
    missedCount: 0,
    createdAt: at,
    updatedAt: at,
  });
  requested?.(run);
  return run;
}

export interface TickResult {
  /** Runs the control plane may dispatch now (punctual or one catch-up). */
  dispatched: ScheduledRun[];
  missed: ScheduledRun[];
  paused: string[];
}

/**
 * One scheduler tick. The stored nextAtMs is the authoritative pending
 * occurrence: it is advanced inside the same transaction that records the run,
 * so a crash can never dispatch the same occurrence twice.
 *
 * Dormancy is coalesced, not replayed. Every occurrence that elapsed while the
 * app was down is counted, but at most one run is created for the episode:
 *
 * - still inside the grace window  -> the punctual run (possibly a little late);
 * - past grace, newest slot fresh  -> one catch-up run, `missedCount = N`;
 * - newest slot older than the horizon, or the daily slot cap is spent -> MISSED.
 */
export function tickScheduledTasks(store: Store, now: Date): TickResult {
  return store.transaction(() => {
    const dispatched: ScheduledRun[] = [];
    const missed: ScheduledRun[] = [];
    const paused: string[] = [];
    const nowMs = now.getTime();
    const at = now.toISOString();
    const quarantine = quarantinedSchedules(store);
    if (quarantine.unknownOwner) return { dispatched, missed, paused };
    for (const task of listScheduledTasks(store, false)) {
      if (quarantine.ids.has(task.id)) continue;
      if (task.state !== 'ACTIVE') continue;
      if (task.nextAtMs === null || task.nextAtMs > nowMs) continue;
      const pending = task.nextAtMs;
      const span = elapsedSpan(task.recurrence, task.timeZone, pending, nowMs);
      if (span.count === 0) continue;
      const late = nowMs - span.firstMs;
      const punctual = late <= graceMs(task.recurrence);
      const newestAge = nowMs - span.lastMs;
      const catchUp = !punctual && newestAge <= CATCH_UP_HORIZON_MS && !span.truncated;
      const missedCount = punctual ? 0 : Math.min(span.count, MISSED_COUNT_CEILING);
      // The run is identified by the occurrence it stands for, so a crash between
      // writing the run and advancing the pointer cannot produce a second one.
      const runId = scheduledRunId(task.id, span.lastMs);
      const existing = readScheduledRun(store, runId);
      const next = advancePast(task.recurrence, task.timeZone, pending, nowMs);
      const scheduledRunCount = task.scheduledRunCount + 1;
      const exhausted =
        next === null || (task.maxRuns !== null && scheduledRunCount >= task.maxRuns);
      if (!existing) {
        const base = {
          id: runId,
          scheduleId: task.id,
          scheduledFor: new Date(span.lastMs).toISOString(),
          attempt: 0,
          taskId: null,
          runId: null,
          claimedAt: null,
          startedAt: null,
          finishedAt: null,
          summary: null,
          missedCount,
          createdAt: at,
          updatedAt: at,
        } as const;
        if (punctual || catchUp) {
          const charge = chargeScheduledSlot(
            store,
            {
              scheduleId: task.id,
              scheduledFor: base.scheduledFor,
              timeZone: task.timeZone,
            },
            now,
          );
          const run: ScheduledRun = charge.limited
            ? {
                ...base,
                trigger: 'SCHEDULE',
                status: 'MISSED',
                errorCode: 'DAILY_LIMIT',
                errorMessage: 'The daily dispatch allowance is spent',
              }
            : {
                ...base,
                trigger: punctual
                  ? late > PUNCTUAL_GRACE_MS
                    ? 'CATCH_UP'
                    : 'SCHEDULE'
                  : 'CATCH_UP',
                status: 'PENDING',
                errorCode: null,
                errorMessage: null,
              };
          writeRun(store, run);
          if (charge.limited) {
            missed.push(run);
            recordScheduledNotice(store, task, run);
          } else dispatched.push(run);
        } else {
          const run: ScheduledRun = {
            ...base,
            trigger: 'SCHEDULE',
            status: 'MISSED',
            errorCode: 'MISSED_WINDOW',
            errorMessage: 'The occurrence fell outside its catch-up window',
          };
          writeRun(store, run);
          missed.push(run);
          recordScheduledNotice(store, task, run);
        }
      }
      const updated: ScheduledTask = {
        ...task,
        nextAt: exhausted || next === null ? null : new Date(next).toISOString(),
        nextAtMs: exhausted ? null : next,
        state: exhausted ? 'COMPLETED' : 'ACTIVE',
        scheduledRunCount,
        // A replay of an already written run (a crash before the pointer moved)
        // advances the pointer but does not count the episode twice.
        missedCount: Math.min(
          task.missedCount + (existing ? 0 : missedCount),
          MISSED_COUNT_CEILING,
        ),
        // Sticky on purpose: the badge explains the newest missed episode until
        // the next one replaces it, instead of vanishing on the next good run.
        lastMissedCount: !existing && missedCount > 0 ? missedCount : task.lastMissedCount,
        revision: task.revision + 1,
        updatedAt: at,
      };
      write(store, updated);
    }
    return { dispatched, missed, paused };
  });
}

export function markScheduledRunDispatched(
  store: Store,
  input: { scheduledRunId: string; taskId: string; runId: string | null },
  now: Date,
): ScheduledRun {
  const run = readScheduledRun(store, input.scheduledRunId);
  if (!run) throw new HoraeError('SCHEDULED_RUN_NOT_FOUND', 'No such scheduled run');
  // A manual run is not a scheduled slot; charging it would let a person's
  // "run now" mask tomorrow's scheduled dispatch from the daily allowance.
  if (run.trigger !== 'MANUAL') {
    const task = readScheduledTask(store, run.scheduleId);
    chargeScheduledSlot(
      store,
      {
        scheduleId: run.scheduleId,
        scheduledFor: run.scheduledFor,
        timeZone: task?.timeZone ?? 'UTC',
      },
      now,
    );
  }
  if (run.status !== 'PENDING') return run;
  return writeRun(store, {
    ...run,
    status: 'DISPATCHED',
    taskId: input.taskId,
    runId: input.runId,
    claimedAt: now.toISOString(),
    attempt: run.attempt + 1,
    updatedAt: now.toISOString(),
  });
}

export function markScheduledRunRunning(
  store: Store,
  input: { scheduledRunId: string; taskId: string; runId: string },
  now: Date,
): ScheduledRun {
  const run = readScheduledRun(store, input.scheduledRunId);
  if (!run) throw new HoraeError('SCHEDULED_RUN_NOT_FOUND', 'No such scheduled run');
  if (run.status !== 'DISPATCHED' && run.status !== 'PENDING') return run;
  const startedAt = run.startedAt ?? now.toISOString();
  const schedule = requireTask(store, run.scheduleId);
  const deadlineAt = new Date(Date.parse(startedAt) + schedule.template.timeoutMs).toISOString();
  const execution = findTaskRun(store, input.taskId, input.runId);
  if (execution) {
    store.putRecord('user-run', execution.id, {
      ...execution,
      scheduledDeadline: { scheduledRunId: run.id, at: deadlineAt },
    });
  }
  return writeRun(store, {
    ...run,
    status: 'RUNNING',
    taskId: input.taskId,
    runId: input.runId,
    startedAt,
    deadlineAt,
    updatedAt: now.toISOString(),
  });
}

export interface SettleScheduledRunInput {
  runId: string;
  status: ScheduledRunStatus;
  errorCode?: string | null | undefined;
  errorMessage?: string | null | undefined;
  summary?: string | null | undefined;
}

/** Writes the run outcome and folds it into the schedule counters. */
export function settleScheduledRun(
  store: Store,
  input: SettleScheduledRunInput,
  now: Date,
): { run: ScheduledRun; task: ScheduledTask | null } {
  const run = readScheduledRun(store, input.runId);
  if (!run) throw new HoraeError('SCHEDULED_RUN_NOT_FOUND', 'No such scheduled run');
  if (
    run.status === 'SUCCEEDED' ||
    run.status === 'FAILED' ||
    run.status === 'CANCELLED' ||
    (run.finishedAt && run.status === input.status && run.errorCode === (input.errorCode ?? null))
  )
    return { run, task: readScheduledTask(store, run.scheduleId) };
  const settled = writeRun(store, {
    ...run,
    status: input.status,
    errorCode: input.errorCode ?? null,
    errorMessage: input.errorMessage ?? null,
    summary: input.summary ?? null,
    finishedAt: now.toISOString(),
    updatedAt: now.toISOString(),
  });
  if (run.runId && run.taskId) {
    const execution = findTaskRun(store, run.taskId, run.runId);
    if (execution?.scheduledDeadline?.scheduledRunId === run.id) {
      delete execution.scheduledDeadline;
      store.putRecord('user-run', execution.id, execution);
    }
  }
  const failed = settled.status === 'FAILED' || settled.status === 'BLOCKED';
  const failure = failed
    ? recordScheduledFailure(
        store,
        { run: settled, kind: settled.status === 'BLOCKED' ? 'BLOCKED' : 'FAILED' },
        now,
      )
    : undefined;
  const task = readScheduledTask(store, settled.scheduleId);
  if (!task) return { run: settled, task: null };
  recordScheduledNotice(store, task, settled, failure);
  // A written reminder or a coalesced skip is neither success nor failure.
  if (settled.status === 'NOTIFIED' || settled.status === 'SKIPPED' || settled.status === 'MISSED')
    return { run: settled, task };
  const succeeded = settled.status === 'SUCCEEDED';
  const blocked = settled.status === 'BLOCKED';
  const failureStreak = succeeded ? 0 : task.failureStreak + 1;
  const runCount = succeeded ? task.runCount + 1 : task.runCount;
  const reachedLimit = task.maxRuns !== null && runCount >= task.maxRuns;
  let state: ScheduledState = task.state;
  let pauseReason =
    succeeded && needsScheduledInput(task.pauseReason) ? 'USER_PAUSED' : task.pauseReason;
  if (task.state === 'ACTIVE' && reachedLimit) state = 'COMPLETED';
  if (blocked && state === 'ACTIVE') {
    state = 'PAUSED';
    // A run parked on an approval must not be retried around the person; the
    // schedule stays down until they answer and explicitly resume it.
    pauseReason =
      settled.errorCode === 'WAITING_APPROVAL' || settled.errorCode === 'WEB_SEARCH_NOT_CONFIGURED'
        ? settled.errorCode
        : 'NEEDS_INPUT';
  } else if (!succeeded && failureStreak >= 3 && state === 'ACTIVE') {
    state = 'PAUSED';
    pauseReason = 'REPEATED_FAILURE';
  }
  const updated = write(store, {
    ...task,
    state,
    pauseReason: state === 'ACTIVE' ? null : pauseReason,
    runCount,
    failureStreak,
    lastRunAt: settled.finishedAt,
    lastRunId: settled.runId ?? task.lastRunId,
    lastStatus: settled.status,
    lastDelivery:
      settled.trigger === 'MANUAL'
        ? { runId: settled.id, at: settled.finishedAt ?? now.toISOString(), kind: 'manual' }
        : {
            runId: settled.id,
            at: settled.finishedAt ?? now.toISOString(),
            kind: settled.trigger === 'CATCH_UP' ? 'catch_up' : 'on_time',
          },
    nextAt: state === 'ACTIVE' ? task.nextAt : null,
    nextAtMs: state === 'ACTIVE' ? task.nextAtMs : null,
    revision: task.revision + 1,
    updatedAt: now.toISOString(),
  });
  return { run: settled, task: updated };
}

export interface ElapsedSpan {
  /** Occurrences that elapsed without an on-time run, newest last. */
  count: number;
  firstMs: number;
  lastMs: number;
  /** The walk hit its bound; the outcome is indistinguishable from "too old". */
  truncated: boolean;
}

const ELAPSED_WALK_LIMIT = 1_000;

/**
 * Every occurrence at or before `nowMs`, starting from the stored pointer.
 *
 * Interval rules have a closed form so a week of five-minute ticks does not walk
 * four thousand steps; every other rule walks at most `ELAPSED_WALK_LIMIT` steps.
 */
export function elapsedSpan(
  recurrence: ScheduledRecurrence,
  timeZone: string,
  pendingMs: number,
  nowMs: number,
): ElapsedSpan {
  if (pendingMs > nowMs)
    return { count: 0, firstMs: pendingMs, lastMs: pendingMs, truncated: false };
  if (recurrence.kind === 'interval') {
    const step = recurrence.everyMinutes * MINUTE;
    const count = Math.floor((nowMs - pendingMs) / step) + 1;
    return { count, firstMs: pendingMs, lastMs: pendingMs + (count - 1) * step, truncated: false };
  }
  let count = 0;
  let cursor = pendingMs;
  while (count < ELAPSED_WALK_LIMIT) {
    count += 1;
    const next = nextAfter(recurrence, timeZone, cursor);
    if (next === null || next > nowMs)
      return { count, firstMs: pendingMs, lastMs: cursor, truncated: false };
    cursor = next;
  }
  return { count, firstMs: pendingMs, lastMs: cursor, truncated: true };
}

export interface ScheduledSlot {
  id: string;
  scheduleId: string;
  /** The occurrence this slot belongs to, never the wall clock of the dispatch. */
  scheduledFor: string;
  dayKey: string;
  chargedAt: string;
}

/** One slot per occurrence: the run identity is the slot identity. */
export function scheduledSlotId(scheduleId: string, scheduledForMs: number): string {
  return 'slot-' + scheduleId + '-' + scheduledForMs;
}

/** Kept local: the ledger is a kernel bookkeeping record, not a wire contract. */
const ScheduledSlotDaySchema = z.strictObject({
  dayKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  count: z.number().int().min(0),
  updatedAt: z.string(),
});

const ScheduledSlotSchema = z.strictObject({
  id: z.string(),
  scheduleId: z.string(),
  scheduledFor: z.string(),
  dayKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  chargedAt: z.string(),
});

export function readScheduledSlot(store: Store, id: string): ScheduledSlot | null {
  const parsed = ScheduledSlotSchema.safeParse(store.getRecord<unknown>(SCHEDULED_SLOT_KIND, id));
  return parsed.success ? parsed.data : null;
}

export function listScheduledSlots(store: Store): ScheduledSlot[] {
  const rows: ScheduledSlot[] = [];
  for (const value of store.listRecords<unknown>(SCHEDULED_SLOT_KIND)) {
    const parsed = ScheduledSlotSchema.safeParse(value);
    if (parsed.success) rows.push(parsed.data);
  }
  return rows;
}

/**
 * How many dispatch slots a local calendar day has already consumed.
 *
 * The day row is the fast path; the per-slot scan is the fallback for a ledger
 * written before the counter existed (and for hand-built test fixtures).
 */
export function dailyDispatchUsage(store: Store, dayKey: string): number {
  const tracked = ScheduledSlotDaySchema.safeParse(
    store.getRecord<unknown>(SCHEDULED_SLOT_DAY_KIND, dayKey),
  );
  if (tracked.success) return tracked.data.count;
  return listScheduledSlots(store).filter((slot) => slot.dayKey === dayKey).length;
}

export interface ChargeScheduledSlotInput {
  scheduleId: string;
  scheduledFor: string;
  timeZone: string;
}

/**
 * Reserve one dispatch slot for an occurrence.
 *
 * Idempotent by occurrence: a retry after a crash, a restart, or a repeated
 * acknowledgement settles the same slot and never charges twice. The reservation
 * lives before dispatch (not after success) because a slot is spent when the
 * scheduler decides to run, which is what the daily cap is protecting.
 */
export function chargeScheduledSlot(
  store: Store,
  input: ChargeScheduledSlotInput,
  now: Date,
): { charged: boolean; limited: boolean; slot: ScheduledSlot | null } {
  const scheduledForMs = Date.parse(input.scheduledFor);
  if (!Number.isFinite(scheduledForMs))
    throw new HoraeError('INVALID_TIMESTAMP', 'Scheduled occurrence has no instant');
  const id = scheduledSlotId(input.scheduleId, scheduledForMs);
  const existing = readScheduledSlot(store, id);
  if (existing) return { charged: false, limited: false, slot: existing };
  const dayKey = localDateString(scheduledForMs, input.timeZone);
  const usage = dailyDispatchUsage(store, dayKey);
  if (usage >= SCHEDULED_LIMITS.dailyDispatches)
    return { charged: false, limited: true, slot: null };
  const slot: ScheduledSlot = {
    id,
    scheduleId: input.scheduleId,
    scheduledFor: new Date(scheduledForMs).toISOString(),
    dayKey,
    chargedAt: now.toISOString(),
  };
  store.putRecord(SCHEDULED_SLOT_KIND, slot.id, slot);
  store.putRecord(SCHEDULED_SLOT_DAY_KIND, dayKey, {
    dayKey,
    count: usage + 1,
    updatedAt: now.toISOString(),
  });
  return { charged: true, limited: false, slot };
}

function failureSignature(scheduleId: string, kind: ScheduledFailure['kind'], code: string | null) {
  return createHash('sha256')
    .update(
      canonicalJson({ scheduleId, kind, code: code ?? 'UNKNOWN', version: 'scheduled-failure-v1' }),
    )
    .digest('hex');
}

function readScheduledFailure(store: Store, id: string): ScheduledFailure | null {
  const parsed = ScheduledFailureSchema.safeParse(
    store.getRecord<unknown>(SCHEDULED_FAILURE_KIND, id),
  );
  return parsed.success ? parsed.data : null;
}

export function listScheduledFailures(
  store: Store,
  input: { scheduleId?: string | undefined; includeAcked?: boolean; limit?: number },
): ScheduledFailure[] {
  const rows: ScheduledFailure[] = [];
  for (const value of store.listRecords<unknown>(SCHEDULED_FAILURE_KIND)) {
    const parsed = ScheduledFailureSchema.safeParse(value);
    if (!parsed.success) continue;
    if (input.scheduleId && parsed.data.scheduleId !== input.scheduleId) continue;
    if (!input.includeAcked && parsed.data.state !== 'UNACKED') continue;
    rows.push(parsed.data);
  }
  return rows
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt) || a.id.localeCompare(b.id))
    .slice(0, input.limit ?? 50);
}

/** The alert queue: only signatures nobody has acknowledged yet. */
export function pendingScheduledFailures(store: Store, scheduleId?: string): ScheduledFailure[] {
  return listScheduledFailures(store, {
    ...(scheduleId ? { scheduleId } : {}),
    includeAcked: false,
    limit: 200,
  });
}

/**
 * Fold a settled failure into the ledger.
 *
 * An acknowledged signature stays acknowledged: the point of the ledger is that
 * a person said "I have seen this one", not "this schedule may never speak
 * again". A *different* signature opens a new unacknowledged entry.
 */
export function recordScheduledFailure(
  store: Store,
  input: { run: ScheduledRun; kind: ScheduledFailure['kind'] },
  now: Date,
): ScheduledFailure {
  const code = input.run.errorCode ?? null;
  const signature = failureSignature(input.run.scheduleId, input.kind, code);
  const id = 'scheduled-failure-' + signature;
  const existing = readScheduledFailure(store, id);
  const at = now.toISOString();
  if (!existing) {
    const created: ScheduledFailure = {
      id,
      scheduleId: input.run.scheduleId,
      signature,
      kind: input.kind,
      code,
      message: input.run.errorMessage ?? null,
      runId: input.run.id,
      occurrences: 1,
      firstSeenAt: at,
      lastSeenAt: at,
      state: 'UNACKED',
      acknowledgedAt: null,
      acknowledgedBy: null,
    };
    store.putRecord(SCHEDULED_FAILURE_KIND, id, created);
    return created;
  }
  const updated: ScheduledFailure = {
    ...existing,
    message: input.run.errorMessage ?? existing.message,
    runId: input.run.id,
    occurrences: Math.min(1_000_000, existing.occurrences + 1),
    lastSeenAt: at,
  };
  store.putRecord(SCHEDULED_FAILURE_KIND, id, updated);
  return updated;
}

export function ackScheduledFailure(
  store: Store,
  input: { id: string },
  now: Date,
): ScheduledFailure {
  const existing = readScheduledFailure(store, input.id);
  if (!existing) throw new HoraeError('SCHEDULED_FAILURE_NOT_FOUND', 'No such scheduled failure');
  if (existing.state === 'ACKED') return existing;
  const acknowledged: ScheduledFailure = {
    ...existing,
    state: 'ACKED',
    acknowledgedAt: now.toISOString(),
    acknowledgedBy: 'desktop-user',
  };
  store.putRecord(SCHEDULED_FAILURE_KIND, acknowledged.id, acknowledged);
  return acknowledged;
}

export {
  canDispatchScheduledRun,
  scheduledRunOutcome,
  type ScheduledRunOutcomeView,
} from './scheduled-run-outcome.js';
