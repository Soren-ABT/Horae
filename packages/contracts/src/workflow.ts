import { z } from 'zod';
import { JsonValueSchema } from './index.js';
import { Hash, Id, Revision } from './user-task-shared.js';
import { ScheduledRecurrenceSchema, TimeZoneSchema } from './scheduled-task.js';

const name = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z][A-Za-z0-9_-]*$/u);
const milliseconds = z.number().int().nonnegative();
const label = z.string().trim().min(1).max(160);
const options = z.strictObject({
  modelEntryId: Id.optional(),
  projectId: Id.optional(),
  projectRevision: Revision.optional(),
  maxSteps: z.number().int().min(1).max(24).default(8),
});
const params = z.record(name, JsonValueSchema);
const commonNode = { id: name, dependencies: z.array(name).max(16).default([]) };
const node = z.discriminatedUnion('kind', [
  z.strictObject({
    ...commonNode,
    kind: z.literal('script'),
    source: z.string().min(1).max(32_768),
    timeoutMs: milliseconds.min(500).max(60_000).default(15_000),
  }),
  z.strictObject({
    ...commonNode,
    kind: z.literal('agent'),
    prompt: z.string().trim().min(1).max(16_000),
    options: options.default({ maxSteps: 8 }),
    timeoutMs: milliseconds.min(1000).max(1_800_000).default(300_000),
  }),
]);
export const WorkflowDefinitionSchema = z.strictObject({
  id: Id,
  name: label,
  parameters: z
    .array(
      z.strictObject({
        name,
        type: z.enum(['string', 'number', 'boolean', 'object', 'array']),
        default: JsonValueSchema.optional(),
      }),
    )
    .max(32)
    .default([]),
  steps: z.array(node).min(1).max(32),
  output: name,
  parallelism: z.number().int().min(1).max(8).default(4),
  timeoutMs: milliseconds.min(1000).max(3_600_000).default(900_000),
});
export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;
export const WorkflowDefinitionRecordSchema = z.strictObject({
  id: Id,
  revision: Revision,
  name: label,
  definitionHash: Hash,
  updatedAt: milliseconds,
});
export type WorkflowDefinitionRecord = z.infer<typeof WorkflowDefinitionRecordSchema>;

export const WorkflowRunStateSchema = z.enum([
  'RUNNING',
  'PAUSED',
  'CANCELLING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
]);
export const WorkflowRunSchema = z.strictObject({
  id: Id,
  requestHash: Hash,
  definitionId: Id,
  definitionRevision: Revision,
  definitionHash: Hash,
  parametersHash: Hash,
  ownerTaskId: Id.nullable(),
  revision: Revision,
  state: WorkflowRunStateSchema,
  reason: z.string().max(128).nullable(),
  deadlineAt: milliseconds,
  createdAt: milliseconds,
  updatedAt: milliseconds,
  resultHash: Hash.nullable(),
});
export type WorkflowRun = z.infer<typeof WorkflowRunSchema>;
export const WorkflowStepRecordSchema = z.strictObject({
  runId: Id,
  nodeId: name,
  kind: z.enum(['script', 'agent']),
  status: z.enum(['PENDING', 'RELEASED', 'PAUSED', 'SUCCEEDED', 'FAILED', 'CANCELLED']),
  childTaskId: Id.nullable(),
  childRunId: Id.nullable(),
  leaseId: Id.nullable(),
  runtimeOwnerEpoch: Revision.nullable(),
  startedAt: milliseconds.nullable(),
  outputHash: Hash.nullable(),
  reason: z.string().max(128).nullable(),
});
export type WorkflowStep = z.infer<typeof WorkflowStepRecordSchema>;
export type WorkflowRunView = WorkflowRun & { steps: WorkflowStep[] };
export const WorkflowRunRequestSchema = z.strictObject({
  runId: Id,
  definitionId: Id,
  expectedRevision: Revision,
  parameters: params.default({}),
  ownerTaskId: Id.nullable().default(null),
});
export type WorkflowRunRequest = z.infer<typeof WorkflowRunRequestSchema>;

const scheduleFields = {
  recurrence: ScheduledRecurrenceSchema,
  timeZone: TimeZoneSchema,
  maxRuns: z.number().int().min(1).max(1000).default(100),
};
export const WorkflowScheduleSchema = z.strictObject({
  id: Id,
  definitionId: Id,
  definitionRevision: Revision,
  definitionHash: Hash,
  parametersHash: Hash,
  ...scheduleFields,
  revision: Revision,
  state: z.enum(['ACTIVE', 'PAUSED', 'COMPLETE']),
  nextAt: milliseconds.nullable(),
  runs: milliseconds,
  lastRunId: Id.nullable(),
});
export type WorkflowSchedule = z.infer<typeof WorkflowScheduleSchema>;
const run = { runId: Id };
const schedule = { scheduleId: Id };
export const WorkflowCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('define'),
    definition: WorkflowDefinitionSchema,
    expectedRevision: Revision.nullable(),
  }),
  z.strictObject({ action: z.literal('definition'), definitionId: Id }),
  z.strictObject({ action: z.literal('definitions') }),
  z.strictObject({ action: z.literal('start'), input: WorkflowRunRequestSchema }),
  z.strictObject({ action: z.literal('get'), ...run }),
  z.strictObject({
    action: z.literal('list'),
    ownerTaskId: Id.optional(),
    limit: z.number().int().min(1).max(64).default(20),
  }),
  z.strictObject({ action: z.literal('result'), ...run }),
  z.strictObject({
    action: z.enum(['pause', 'resume', 'cancel']),
    ...run,
    expectedRevision: Revision,
  }),
  z.strictObject({
    action: z.literal('schedule'),
    ...schedule,
    ...scheduleFields,
    definitionId: Id,
    definitionRevision: Revision,
    parameters: params.default({}),
    expectedRevision: Revision.nullable(),
  }),
  z.strictObject({ action: z.literal('schedules') }),
  z.strictObject({
    action: z.enum(['pause_schedule', 'resume_schedule']),
    ...schedule,
    expectedRevision: Revision,
  }),
]);
export type WorkflowCommand = z.input<typeof WorkflowCommandSchema>;
export type WorkflowReply<C extends WorkflowCommand> = C['action'] extends 'list'
  ? WorkflowRun[]
  : C['action'] extends 'result'
    ? { run: WorkflowRunView; result: unknown }
    : C['action'] extends 'definitions'
      ? WorkflowDefinitionRecord[]
      : C['action'] extends 'definition'
        ? { record: WorkflowDefinitionRecord; definition: WorkflowDefinition }
        : C['action'] extends 'define'
          ? WorkflowDefinitionRecord
          : C['action'] extends 'schedules'
            ? WorkflowSchedule[]
            : C['action'] extends 'schedule' | 'pause_schedule' | 'resume_schedule'
              ? WorkflowSchedule
              : WorkflowRunView;

export const WorkflowRunChangedSchema = z.strictObject({
  runId: Id,
  revision: Revision,
  state: WorkflowRunStateSchema,
  reason: WorkflowRunSchema.shape.reason,
  resultHash: Hash.nullable(),
});
export const WorkflowStepChangedSchema = z.strictObject({
  runId: Id,
  nodeId: name,
  state: WorkflowStepRecordSchema.shape.status,
  reason: WorkflowRunSchema.shape.reason,
  outputHash: Hash.nullable(),
});
