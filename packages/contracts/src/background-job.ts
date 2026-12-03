import { IdentifierSchema, Sha256HexSchema as DigestSchema } from './protocol-primitives.js';
import { z } from 'zod';
import { HostExecArgvSchema } from './host-exec.js';

/**
 * A background job is a durable object, not a turn.
 *
 * The job outlives the turn that started it and the task that owns it; only an
 * explicit stop, or the process itself, can end it. See `jobs.ts` for why the
 * record has no `finishedAt`: a missing settlement is an unfinished job, never
 * an invented completion time.
 */
export const BACKGROUND_JOB_LIMITS = Object.freeze({
  /** Unsettled jobs one task may hold at once. */
  perTask: 8,
  /** Rows one list call returns. */
  listed: 100,
  /** Bytes one tail page may return. */
  tailPageBytes: 16_384,
  /** Upper bound for a requested tail page. */
  tailMaxBytes: 65_536,
  /** Largest retained log file a job may accumulate before it is stopped. */
  logBytes: 16 * 1024 * 1024,
});

export const BACKGROUND_JOB_STATUSES = [
  /** A process was admitted and may be running. */
  'RUNNING',
  /** A stop was requested; the process has not settled yet. */
  'STOPPING',
  /** The process exited with code 0 and the fact was observed. */
  'COMPLETED',
  /** The process exited non-zero, failed to start, or exceeded its bounds. */
  'FAILED',
  /** The process was stopped on request. */
  'KILLED',
  /** No settlement exists; a crash or restart left the outcome unsettled. */
  'UNKNOWN',
] as const;
export const BackgroundJobStatusSchema = z.enum(BACKGROUND_JOB_STATUSES);
export type BackgroundJobStatus = z.infer<typeof BackgroundJobStatusSchema>;

/** Statuses that carry a proved end. UNKNOWN is not settled and has no end time. */
export const BACKGROUND_JOB_TERMINAL_STATUSES = ['COMPLETED', 'FAILED', 'KILLED'] as const;

export const BackgroundJobRecordSchema = z.strictObject({
  id: IdentifierSchema,
  taskId: IdentifierSchema,
  ownerEpoch: z.number().int().min(1),
  operationId: IdentifierSchema,
  kind: z.literal('host.exec'),
  /** Exact argv the process was started with, so a list row can be judged. */
  argv: z.array(z.string()).min(1).max(64),
  cwd: z.string(),
  argvHash: DigestSchema,
  /** Kernel-assigned process id; null only between registration and launch. */
  pid: z.number().int().positive().nullable(),
  status: BackgroundJobStatusSchema,
  exitCode: z.number().int().nullable(),
  signal: z.string().max(64).nullable(),
  timeoutMs: z.number().int().min(0),
  maxOutputBytes: z.number().int().min(0),
  /** Bytes retained in the durable log at the last observation. */
  logBytes: z.number().int().min(0),
  truncated: z.boolean(),
  /** True while the outcome is unknown because the kernel that launched it is gone. */
  adopted: z.boolean(),
  stopCause: z.string().max(512).nullable(),
  reason: z.string().max(2_048).nullable(),
  startedAt: z.string(),
  launchedAt: z.string().nullable(),
  stopRequestedAt: z.string().nullable(),
  /** Set only when an observed settlement exists; never invented on restart. */
  settledAt: z.string().nullable(),
  adoptedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type BackgroundJobRecord = z.infer<typeof BackgroundJobRecordSchema>;

/** A tail page over the durable job log. Offsets are bytes, not lines. */
export const BackgroundJobTailSchema = z.strictObject({
  jobId: IdentifierSchema,
  offsetBytes: z.number().int().min(0),
  nextOffsetBytes: z.number().int().min(0).nullable(),
  totalBytes: z.number().int().min(0),
  content: z.string(),
  integrity: z.enum(['OK', 'MISSING_LOG']),
});
export type BackgroundJobTail = z.infer<typeof BackgroundJobTailSchema>;

export const StartBackgroundJobInputSchema = z.strictObject({
  taskId: IdentifierSchema,
  /** Client-supplied idempotency key: one operation starts at most one job. */
  operationId: IdentifierSchema,
  argv: HostExecArgvSchema,
  cwd: z.string().max(1_024),
  timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
  maxOutputBytes: z
    .number()
    .int()
    .min(1_024)
    .max(16 * 1024 * 1024)
    .optional(),
});
export type StartBackgroundJobInput = z.infer<typeof StartBackgroundJobInputSchema>;

export const StopBackgroundJobInputSchema = z.strictObject({
  taskId: IdentifierSchema,
  jobId: IdentifierSchema,
});
export type StopBackgroundJobInput = z.infer<typeof StopBackgroundJobInputSchema>;

export const GetBackgroundJobsInputSchema = z.strictObject({
  taskId: IdentifierSchema,
  limit: z.number().int().min(1).max(BACKGROUND_JOB_LIMITS.listed).optional(),
});
export type GetBackgroundJobsInput = z.infer<typeof GetBackgroundJobsInputSchema>;

export const TailBackgroundJobInputSchema = z.strictObject({
  taskId: IdentifierSchema,
  jobId: IdentifierSchema,
  offsetBytes: z.number().int().min(0).optional(),
  maxBytes: z.number().int().min(1).max(BACKGROUND_JOB_LIMITS.tailMaxBytes).optional(),
});
export type TailBackgroundJobInput = z.infer<typeof TailBackgroundJobInputSchema>;

export const UserBackgroundJobsViewSchema = z.strictObject({
  taskId: IdentifierSchema,
  /** Unsettled jobs first, then newest-first by createdAt. */
  jobs: z.array(BackgroundJobRecordSchema).max(BACKGROUND_JOB_LIMITS.listed),
});
export type UserBackgroundJobsView = z.infer<typeof UserBackgroundJobsViewSchema>;
