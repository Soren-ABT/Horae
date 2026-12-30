import { z } from 'zod';
import { IdentifierSchema, RevisionSchema, TimestampSchema } from './index.js';
import { DomainModeSchema } from './modes.js';
import { WebSearchProviderSchema, type WebSearchProvider } from './web-search.js';

const Id = IdentifierSchema;
const Text = z.string().max(32768);

/** A scheduled task is a user-level plan; it never borrows an existing task's identity. */
export const SCHEDULED_POLICY_VERSION = 'scheduled-task-v1' as const;
export const SCHEDULED_LIMITS = Object.freeze({
  maxSchedules: 500,
  minIntervalMinutes: 5,
  maxIntervalMinutes: 1_440,
  maxRuns: 10_000,
  maxInstructionBytes: 32_768,
  dailyDispatches: 96,
  maxConcurrentRuns: 2,
  trashRetentionDays: 30,
  maxStepsPerRun: 200,
  minTimeoutMs: 60_000,
  maxTimeoutMs: 3_600_000,
});

/** Asia/Shanghai and UTC are accepted; abbreviations and fixed offsets are not. */
export const TimeZoneSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^(UTC|[A-Za-z][A-Za-z0-9_+-]*\/[A-Za-z0-9_+/-]+)$/, 'Expected an IANA time zone');

const ClockSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected HH:MM');

export const ScheduledStateSchema = z.enum(['ACTIVE', 'PAUSED', 'BLOCKED', 'COMPLETED', 'DELETED']);
export type ScheduledState = z.infer<typeof ScheduledStateSchema>;

export const ScheduledGroupSchema = z.enum(['running', 'paused', 'done']);
export type ScheduledGroup = z.infer<typeof ScheduledGroupSchema>;

export const ScheduledIntensitySchema = z.enum(['LOW', 'MEDIUM', 'HIGH']);
export const ScheduledNotifySchema = z.enum(['ALL', 'IMPORTANT', 'FAILED_ONLY']);
export type ScheduledNotify = z.infer<typeof ScheduledNotifySchema>;

export const ScheduledRecurrenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('once'), at: TimestampSchema }),
  z.strictObject({
    kind: z.literal('interval'),
    everyMinutes: z
      .number()
      .int()
      .min(SCHEDULED_LIMITS.minIntervalMinutes)
      .max(SCHEDULED_LIMITS.maxIntervalMinutes),
  }),
  z.strictObject({ kind: z.literal('daily'), time: ClockSchema }),
  z.strictObject({ kind: z.literal('weekdays'), time: ClockSchema }),
  z.strictObject({
    kind: z.literal('weekly'),
    time: ClockSchema,
    weekdays: z
      .array(z.number().int().min(1).max(7))
      .min(1)
      .max(7)
      .refine((days) => new Set(days).size === days.length, 'Duplicate weekday'),
  }),
  /**
   * 自定义面板：重复单位（每小时/每天/每周/每月/每年）× 每隔 N 个单位。
   * anchorDate 是「开始时间」所在本地日期，由服务端在建任务时写入；
   * 单位专属字段（weekdays/dayOfMonth/monthOfYear）在算法层校验。
   */
  z.strictObject({
    kind: z.literal('custom'),
    unit: z.enum(['hour', 'day', 'week', 'month', 'year']),
    every: z.number().int().min(1).max(52),
    /** 每天/每周/每月/每年的「开始时间」；每小时不使用该字段。 */
    time: ClockSchema.optional(),
    /** 每小时专用的「在第几分钟」。 */
    minute: z.number().int().min(0).max(59).optional(),
    /** 每小时的锚点时刻，由服务端在建任务时写入。 */
    anchorAt: TimestampSchema.optional(),
    weekdays: z
      .array(z.number().int().min(1).max(7))
      .min(1)
      .max(7)
      .refine((days) => new Set(days).size === days.length, 'Duplicate weekday')
      .optional(),
    dayOfMonth: z.number().int().min(1).max(31).optional(),
    monthOfYear: z.number().int().min(1).max(12).optional(),
    anchorDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('monthly'),
    time: ClockSchema,
    dayOfMonth: z.number().int().min(1).max(31),
  }),
]);
export type ScheduledRecurrence = z.infer<typeof ScheduledRecurrenceSchema>;
export type ScheduledRecurrenceKind = ScheduledRecurrence['kind'];

const NamedTextSchema = z.strictObject({ id: Id, text: Text });

export const ScheduledTemplateSchema = z.strictObject({
  mode: DomainModeSchema,
  strategy: z.enum(['SINGLE', 'ULTRA']).optional(),
  executorPool: z.enum(['LARGE_EXECUTOR', 'SMALL_EXECUTOR']).optional(),
  pinnedModelEntryId: Id.nullable().optional(),
  projectId: Id.optional(),
  projectRevision: RevisionSchema.optional(),
  hardConstraints: z.array(NamedTextSchema).max(32).optional(),
  permissionProfile: z.literal('RESTRICTED'),
  webSearch: z.union([z.boolean(), WebSearchProviderSchema]).optional(),
  maxStepsPerRun: z.number().int().min(1).max(SCHEDULED_LIMITS.maxStepsPerRun),
  timeoutMs: z.number().int().min(SCHEDULED_LIMITS.minTimeoutMs).max(SCHEDULED_LIMITS.maxTimeoutMs),
});
export type ScheduledTemplate = z.infer<typeof ScheduledTemplateSchema>;

export function scheduledSearchProvider(
  value: ScheduledTemplate['webSearch'],
): WebSearchProvider | null {
  if (value === false) return null;
  return value === true || value === undefined ? 'public' : value;
}

export const ScheduledRunStatusSchema = z.enum([
  'PENDING',
  'DISPATCHED',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'BLOCKED',
  'CANCELLED',
  'MISSED',
  'SKIPPED',
  'NOTIFIED',
]);
export type ScheduledRunStatus = z.infer<typeof ScheduledRunStatusSchema>;

export function needsScheduledInput(code: string | null | undefined): boolean {
  return code === 'NEEDS_INPUT' || code === 'WEB_SEARCH_NOT_CONFIGURED';
}

export const ScheduledNoticeSchema = z.strictObject({
  scheduleId: Id,
  runId: Id,
  title: z.string().min(1).max(512),
  status: ScheduledRunStatusSchema.exclude(['PENDING', 'DISPATCHED', 'RUNNING']),
});
export type ScheduledNotice = z.infer<typeof ScheduledNoticeSchema>;

export const ScheduledDeliverySchema = z.strictObject({
  runId: Id,
  at: TimestampSchema,
  kind: z.enum(['on_time', 'late', 'catch_up', 'manual']),
});
export type ScheduledDelivery = z.infer<typeof ScheduledDeliverySchema>;

export const ScheduledTaskSchema = z.strictObject({
  id: Id,
  revision: RevisionSchema,
  title: z.string().trim().min(1).max(512),
  instruction: z.string().trim().min(1).max(32_768),
  recurrence: ScheduledRecurrenceSchema,
  timeZone: TimeZoneSchema,
  state: ScheduledStateSchema,
  nextAt: TimestampSchema.nullable(),
  nextAtMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  lastRunAt: TimestampSchema.nullable(),
  lastRunId: Id.nullable(),
  lastStatus: ScheduledRunStatusSchema.nullable(),
  lastDelivery: ScheduledDeliverySchema.nullable(),
  scheduledRunCount: z.number().int().min(0).max(1_000_000),
  runCount: z.number().int().min(0).max(1_000_000),
  maxRuns: z.number().int().min(1).max(SCHEDULED_LIMITS.maxRuns).nullable(),
  pauseReason: z.string().max(2_048).nullable(),
  failureStreak: z.number().int().min(0).max(1_000),
  /** Every occurrence that elapsed without an on-time run, cumulative. */
  missedCount: z.number().int().min(0).max(1_000_000).default(0),
  /** Occurrences represented by the newest catch-up/missed episode; drives "missed ×N". */
  lastMissedCount: z.number().int().min(0).max(1_000_000).default(0),
  notifyPolicy: ScheduledNotifySchema,
  newConversationPerRun: z.boolean(),
  threadTaskId: Id.nullable(),
  runOnDevice: z.boolean(),
  intensity: ScheduledIntensitySchema,
  template: ScheduledTemplateSchema,
  capabilityHash: z.string().regex(/^[a-f0-9]{64}$/),
  origin: z.strictObject({ taskId: Id.optional(), messageId: Id.optional() }),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  deletedAt: TimestampSchema.nullable(),
  policyVersion: z.literal(SCHEDULED_POLICY_VERSION),
});
export type ScheduledTask = z.infer<typeof ScheduledTaskSchema>;

export const ScheduledRunSchema = z.strictObject({
  id: Id,
  scheduleId: Id,
  scheduledFor: TimestampSchema,
  retryOf: Id.optional(),
  trigger: z.enum(['SCHEDULE', 'MANUAL', 'CATCH_UP']),
  status: ScheduledRunStatusSchema,
  attempt: z.number().int().min(0).max(3),
  taskId: Id.nullable(),
  runId: Id.nullable(),
  claimedAt: TimestampSchema.nullable(),
  startedAt: TimestampSchema.nullable(),
  deadlineAt: TimestampSchema.optional(),
  finishedAt: TimestampSchema.nullable(),
  errorCode: z.string().max(128).nullable(),
  errorMessage: z.string().max(2_048).nullable(),
  summary: z.string().max(4_096).nullable(),
  /** Occurrences this run stands for; 0 for an on-time run, N for a coalesced catch-up. */
  missedCount: z.number().int().min(0).max(1_000_000).default(0),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type ScheduledRun = z.infer<typeof ScheduledRunSchema>;

export interface ScheduledRunPage {
  items: Array<ScheduledRun & { approvalPending: boolean }>;
  total: number;
  nextCursor: string | null;
}

export const ScheduledTaskViewSchema = ScheduledTaskSchema.safeExtend({
  group: ScheduledGroupSchema,
  canResume: z.boolean(),
  canRunNow: z.boolean(),
});
export type ScheduledTaskView = z.infer<typeof ScheduledTaskViewSchema>;

const Expected = { expectedRevision: RevisionSchema };

export const CreateScheduledTaskInputSchema = z.strictObject({
  requestId: Id,
  title: z.string().trim().min(1).max(512),
  instruction: z.string().trim().min(1).max(32_768),
  recurrence: ScheduledRecurrenceSchema,
  timeZone: TimeZoneSchema,
  template: ScheduledTemplateSchema,
  notifyPolicy: ScheduledNotifySchema.default('IMPORTANT'),
  newConversationPerRun: z.boolean().default(false),
  runOnDevice: z.boolean().default(true),
  intensity: ScheduledIntensitySchema.default('MEDIUM'),
  maxRuns: z.number().int().min(1).max(SCHEDULED_LIMITS.maxRuns).nullable().default(null),
  origin: z.strictObject({ taskId: Id.optional(), messageId: Id.optional() }).default({}),
});
export type CreateScheduledTaskInput = z.infer<typeof CreateScheduledTaskInputSchema>;

export const UpdateScheduledTaskInputSchema = z.strictObject({
  id: Id,
  ...Expected,
  resumeAfterUpdate: z.literal(true).optional(),
  title: z.string().trim().min(1).max(512).optional(),
  instruction: z.string().trim().min(1).max(32_768).optional(),
  recurrence: ScheduledRecurrenceSchema.optional(),
  timeZone: TimeZoneSchema.optional(),
  template: ScheduledTemplateSchema.optional(),
  notifyPolicy: ScheduledNotifySchema.optional(),
  newConversationPerRun: z.boolean().optional(),
  runOnDevice: z.boolean().optional(),
  intensity: ScheduledIntensitySchema.optional(),
  maxRuns: z.number().int().min(1).max(SCHEDULED_LIMITS.maxRuns).nullable().optional(),
});
export type UpdateScheduledTaskInput = z.infer<typeof UpdateScheduledTaskInputSchema>;

export const SetScheduledTaskStateInputSchema = z.strictObject({
  id: Id,
  ...Expected,
});
export type SetScheduledTaskStateInput = z.infer<typeof SetScheduledTaskStateInputSchema>;

export const RunScheduledTaskInputSchema = z
  .strictObject({
    id: Id,
    requestId: Id,
    missedRunId: Id.optional(),
    retryRunId: Id.optional(),
  })
  .refine((input) => !(input.missedRunId && input.retryRunId));
export type RunScheduledTaskInput = z.infer<typeof RunScheduledTaskInputSchema>;

export const DeleteScheduledTaskInputSchema = z.strictObject({
  id: Id,
  ...Expected,
});
export const RestoreScheduledTaskInputSchema = z.strictObject({
  id: Id,
  ...Expected,
});

export const GetScheduledTaskInputSchema = z.strictObject({ id: Id });

export const ListScheduledTasksInputSchema = z.strictObject({
  query: z.string().trim().max(512).optional(),
  states: z.array(ScheduledStateSchema).max(5).optional(),
  includeDeleted: z.boolean().default(false),
  limit: z.number().int().min(1).max(500).default(100),
  cursor: Id.optional(),
});
export type ListScheduledTasksInput = z.infer<typeof ListScheduledTasksInputSchema>;

export const ListScheduledRunsInputSchema = z.strictObject({
  scheduleId: Id,
  limit: z.number().int().min(1).max(100).default(50),
  cursor: Id.optional(),
});
export type ListScheduledRunsInput = z.infer<typeof ListScheduledRunsInputSchema>;

/**
 * One durable failure signature.
 *
 * The ledger exists so a repeatedly failing schedule pages a person once, not
 * once per attempt: the signature is stable across runs, and an acknowledgement
 * is a person's statement that they have seen *this* signature. A later failure
 * with the same signature stays acknowledged instead of re-alerting.
 */
export const ScheduledFailureStateSchema = z.enum(['UNACKED', 'ACKED']);
export type ScheduledFailureState = z.infer<typeof ScheduledFailureStateSchema>;

export const ScheduledFailureSchema = z.strictObject({
  id: Id,
  scheduleId: Id,
  /** sha256 of the schedule id plus the failure kind and code. */
  signature: z.string().regex(/^[a-f0-9]{64}$/),
  kind: z.enum(['FAILED', 'BLOCKED']),
  code: z.string().max(128).nullable(),
  message: z.string().max(2_048).nullable(),
  runId: Id,
  occurrences: z.number().int().min(1).max(1_000_000),
  firstSeenAt: TimestampSchema,
  lastSeenAt: TimestampSchema,
  state: ScheduledFailureStateSchema,
  acknowledgedAt: TimestampSchema.nullable(),
  acknowledgedBy: z.literal('desktop-user').nullable(),
});
export type ScheduledFailure = z.infer<typeof ScheduledFailureSchema>;

/** Unreadable execution debt is quarantined, never normalized into a terminal state. */
export interface ScheduledRecoveryIssue {
  recordKind: 'scheduled-task' | 'scheduled-run';
  recordId: string;
  scheduleId: string | null;
  code: 'SCHEDULED_RECORD_UNREADABLE';
  sourceHash: string;
}

export interface ScheduledFailurePage {
  items: ScheduledFailure[];
  recoveryIssues: ScheduledRecoveryIssue[];
  recoveryIssueCount: number;
}

export const ListScheduledFailuresInputSchema = z.strictObject({
  scheduleId: Id.optional(),
  includeAcked: z.boolean().default(false),
  limit: z.number().int().min(1).max(200).default(50),
});
export type ListScheduledFailuresInput = z.infer<typeof ListScheduledFailuresInputSchema>;

export const AckScheduledFailureInputSchema = z.strictObject({ id: Id });
export type AckScheduledFailureInput = z.infer<typeof AckScheduledFailureInputSchema>;
