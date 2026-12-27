import {
  WireIdentifierSchema as id,
  Sha256HexSchema as revisionHash,
} from './protocol-primitives.js';
import { z } from 'zod';

/** Maximum UTF-8 payload per NDJSON event, excluding the newline delimiter. */
export const MAX_SESSION_EVENT_BYTES = 262_144;
export const RUN_OUTCOMES = [
  'RUNNING',
  'WAITING_APPROVAL',
  'DELIVERED',
  'NEEDS_INPUT',
  'PAUSED',
  'CANCELLED',
  'FAILED',
] as const;

const count = z.number().int().nonnegative();
export const GoalStateSchema = z.enum([
  'ACTIVE',
  'PAUSED',
  'BLOCKED',
  'BUDGET_EXHAUSTED',
  'COMPLETE',
  'CANCELLED',
]);
export const GoalChangedSchema = z.strictObject({
  goalId: id,
  revision: count.min(1),
  state: GoalStateSchema,
  runId: id.nullable(),
  reason: z.string().trim().min(1).max(2048).nullable(),
});
export type GoalChanged = z.infer<typeof GoalChangedSchema>;

const run = z.object({
  id,
  outcome: z.enum(RUN_OUTCOMES),
  reason: z.string().nullable(),
  maxSteps: count,
  stepsAllocated: count,
});
const message = z.object({
  id,
  sequence: count,
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  truncated: z.boolean(),
});
const stamp = { sequence: count, at: count };
const runEvent = z.discriminatedUnion('type', [
  z.object({ ...stamp, type: z.enum(['run.started', 'run.resumed']), runId: id }),
  z.object({ ...stamp, type: z.literal('message'), message }),
  z.object({ ...stamp, type: z.literal('tool.started'), toolId: id, name: z.string() }),
  z.object({ ...stamp, type: z.literal('tool.finished'), toolId: id, status: z.string() }),
  z.object({ ...stamp, type: z.literal('approval.requested'), approvalId: id, toolId: id }),
  z.object({ ...stamp, type: z.literal('goal.changed'), goal: GoalChangedSchema }),
]);
const heartbeat = z.object({ type: z.literal('stream.heartbeat') });
const streamError = z.object({
  type: z.literal('stream.error'),
  code: z.string(),
  message: z.string(),
});
export const SessionStreamEventSchema = z.discriminatedUnion('type', [
  ...runEvent.options,
  heartbeat,
  streamError,
  z.object({ type: z.literal('stream.ready'), sessionId: id, runId: id, cursor: count }),
  z.object({ type: z.literal('stream.cursor'), cursor: count }),
  z.object({
    type: z.literal('output.preview'),
    operationId: id,
    fromSequence: count.optional(),
    nextSequence: count,
    preparingTools: count.optional(),
    rateLimitWait: z
      .object({ attempt: count, retryAt: count, reason: z.literal('overload').optional() })
      .optional(),
    text: z.string(),
    reset: z.boolean(),
    truncated: z.boolean(),
  }),
  z.object({ type: z.literal('run.status'), cursor: count, run }),
]);
const workspaceChange = z.object({
  path: z.string(),
  kind: z.enum(['added', 'modified', 'removed']),
});
export const MAX_WORKSPACE_WATCH_CHANGES = 128;
export const WorkspaceWatchEventSchema = z.discriminatedUnion('type', [
  heartbeat,
  streamError,
  z.object({
    type: z.literal('workspace.ready'),
    workspaceId: id,
    revisionHash,
    path: z.string().nullable(),
  }),
  z.object({
    type: z.literal('workspace.changed'),
    revisionHash,
    changes: z.array(workspaceChange).max(MAX_WORKSPACE_WATCH_CHANGES),
  }),
  z.object({ type: z.literal('workspace.reset'), revisionHash }),
]);
export type SessionMessage = z.infer<typeof message>;
export type SessionRun = z.infer<typeof run>;
export type RunOutcome = SessionRun['outcome'];
export type RunEvent = z.infer<typeof runEvent>;
export type SessionStreamEvent = z.infer<typeof SessionStreamEventSchema>;
export type WorkspaceFileChange = z.infer<typeof workspaceChange>;
export type WorkspaceWatchEvent = z.infer<typeof WorkspaceWatchEventSchema>;
