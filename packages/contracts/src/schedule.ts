import { WireIdentifierSchema as Id, RevisionSchema as Revision } from './protocol-primitives.js';
import { z } from 'zod';

export const SCHEDULE_POLICY_VERSION = 'schedule-v1' as const;
export const SCHEDULE_LIMITS = Object.freeze({
  minIntervalMinutes: 5,
  maxIntervalMinutes: 1_440,
  maxRuns: 50,
});

export const ScheduleStateSchema = z.enum([
  'ACTIVE',
  'PAUSED',
  'EXHAUSTED',
  'BLOCKED',
  'CANCELLED',
]);
export type ScheduleState = z.infer<typeof ScheduleStateSchema>;

export const ScheduleSchema = z.strictObject({
  id: Id,
  taskId: Id,
  intervalMinutes: z
    .number()
    .int()
    .min(SCHEDULE_LIMITS.minIntervalMinutes)
    .max(SCHEDULE_LIMITS.maxIntervalMinutes),
  maxRuns: z.number().int().min(1).max(SCHEDULE_LIMITS.maxRuns),
  runsUsed: z.number().int().min(0).max(SCHEDULE_LIMITS.maxRuns),
  nextAt: z.string(),
  state: ScheduleStateSchema,
  authorizationVersion: Revision,
  createdAt: z.string(),
  updatedAt: z.string(),
  reason: z.string().max(2_048).nullable(),
  policyVersion: z.literal(SCHEDULE_POLICY_VERSION),
});
export type Schedule = z.infer<typeof ScheduleSchema>;

export const CreateScheduleInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: Revision,
  intervalMinutes: z
    .number()
    .int()
    .min(SCHEDULE_LIMITS.minIntervalMinutes)
    .max(SCHEDULE_LIMITS.maxIntervalMinutes),
  maxRuns: z.number().int().min(1).max(SCHEDULE_LIMITS.maxRuns),
});
export type CreateScheduleInput = z.infer<typeof CreateScheduleInputSchema>;

export const CancelScheduleInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: Revision,
});
export type CancelScheduleInput = z.infer<typeof CancelScheduleInputSchema>;

export const GetScheduleInputSchema = z.strictObject({ taskId: Id });
