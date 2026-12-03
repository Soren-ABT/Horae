import { z } from 'zod';
import { IdentifierSchema, RevisionSchema, TimestampSchema } from './index.js';
import { UserRunMaxStepsSchema } from './user-task-commands.js';

export const TASK_PLAN_LIMITS = Object.freeze({ summary: 2048, items: 24, itemText: 512 });
const ItemText = z.string().trim().min(1).max(TASK_PLAN_LIMITS.itemText);
const ItemStatus = z.enum(['TODO', 'DONE']);

export const TaskPlanItemSchema = z.strictObject({
  id: IdentifierSchema,
  text: ItemText,
  status: ItemStatus,
});

export const TaskPlanSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: IdentifierSchema,
  version: RevisionSchema,
  revision: RevisionSchema,
  inputVersion: RevisionSchema,
  contractVersion: RevisionSchema,
  authorizationVersion: RevisionSchema,
  state: z.enum(['DRAFT', 'APPROVED', 'EXECUTING', 'CLOSED']),
  summary: z.string().max(TASK_PLAN_LIMITS.summary),
  items: TaskPlanItemSchema.array().min(1).max(TASK_PLAN_LIMITS.items),
  approvedRevision: RevisionSchema.nullable(),
  runId: IdentifierSchema.nullable(),
  updatedAt: TimestampSchema,
});
export type TaskPlan = z.infer<typeof TaskPlanSchema>;
export const TaskPlanContextSchema = TaskPlanSchema.pick({
  revision: true,
  summary: true,
  items: true,
}).extend({
  phase: z.enum(['PLANNING', 'EXECUTING']),
});
export type TaskPlanContext = z.infer<typeof TaskPlanContextSchema>;

export const GetTaskPlanInputSchema = z.strictObject({ taskId: IdentifierSchema });

const Ref = {
  ...GetTaskPlanInputSchema.shape,
  expectedVersion: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  expectedInputVersion: RevisionSchema,
  expectedContractVersion: RevisionSchema,
  expectedAuthorizationVersion: RevisionSchema,
};
const Existing = { ...Ref, expectedRevision: RevisionSchema };

export const ApplyTaskPlanInputSchema = z.discriminatedUnion('action', [
  z.strictObject({
    ...Ref,
    action: z.literal('EDIT'),
    summary: z.string().trim().max(TASK_PLAN_LIMITS.summary),
    items: ItemText.array().min(1).max(TASK_PLAN_LIMITS.items),
  }),
  z.strictObject({ ...Existing, action: z.literal('APPROVE') }),
  z.strictObject({ ...Existing, action: z.literal('START'), maxSteps: UserRunMaxStepsSchema }),
  z.strictObject({
    ...Existing,
    action: z.literal('SET_ITEM'),
    itemId: IdentifierSchema,
    status: ItemStatus,
  }),
  z.strictObject({ ...Existing, action: z.literal('CLOSE') }),
]);
export type ApplyTaskPlanInput = z.input<typeof ApplyTaskPlanInputSchema>;
