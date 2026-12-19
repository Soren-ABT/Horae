import { z } from 'zod';
import { Id, Revision } from './user-task-shared.js';

const tokens = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const objective = z.string().trim().min(1).max(8192);
const reason = z.string().trim().min(1).max(2048);
import { GoalStateSchema } from './session-stream.js';
export { GoalStateSchema, GoalChangedSchema, type GoalChanged } from './session-stream.js';
export const SessionGoalSchema = z.strictObject({
  id: Id,
  taskId: Id,
  revision: Revision,
  objective,
  state: GoalStateSchema,
  reason: reason.nullable(),
  tokenBudget: tokens.min(1).nullable(),
  tokensUsed: tokens,
  tokensReserved: tokens,
  continuationLimit: z.number().int().min(1).max(100),
  continuations: z.number().int().nonnegative(),
  maxSteps: z.number().int().min(1).max(200),
  managedRunId: Id.nullable(),
  observedRunId: Id.nullable(),
  finalMessageId: Id.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type SessionGoal = z.infer<typeof SessionGoalSchema>;

const lookup = { taskId: Id };
const change = { ...lookup, expectedRevision: Revision };
/** Narrow desktop surface: no cross-task listing or invented completion evidence. */
export const DesktopGoalCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get'), ...lookup }),
  z.strictObject({
    action: z.literal('set'),
    ...lookup,
    expectedRevision: Revision.nullable(),
    objective,
    tokenBudget: tokens.min(1).nullable().optional(),
    continuationLimit: SessionGoalSchema.shape.continuationLimit.optional(),
    maxSteps: SessionGoalSchema.shape.maxSteps.optional(),
  }),
  z.strictObject({ action: z.literal('pause'), ...change }),
  z.strictObject({ action: z.literal('resume'), ...change }),
  z.strictObject({ action: z.literal('cancel'), ...change }),
]);
export type DesktopGoalCommand = z.input<typeof DesktopGoalCommandSchema>;
export const GoalCommandSchema = z.discriminatedUnion('action', [
  ...DesktopGoalCommandSchema.options,
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('block'), ...change, reason }),
  z.strictObject({ action: z.literal('complete'), ...change, reason }),
]);
export type GoalCommand = z.input<typeof GoalCommandSchema>;
export type GoalReply<C extends GoalCommand> = C['action'] extends 'list'
  ? SessionGoal[]
  : C['action'] extends 'get'
    ? SessionGoal | null
    : SessionGoal;

export const GoalProgressSchema = z.strictObject({
  goalId: Id,
  revision: Revision,
  state: z.enum(['COMPLETE', 'BLOCKED']),
  reason,
});
export const GoalContextSchema = SessionGoalSchema.pick({
  id: true,
  revision: true,
  objective: true,
  tokenBudget: true,
  tokensUsed: true,
  tokensReserved: true,
});
export type GoalContext = z.infer<typeof GoalContextSchema>;

export const AdvanceGoalInputSchema = z.strictObject({
  ...change,
  expectedTaskRevision: Revision,
  preflightError: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{1,80}$/)
    .optional(),
});
