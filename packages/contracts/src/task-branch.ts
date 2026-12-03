import { z } from 'zod';
import { SessionTitleSchema } from './protocol-primitives.js';
import { MAX_BUDGET_UNITS } from './limits.js';
import type { TaskView } from './task-view.js';

const Id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:@-]+$/);
export const MAX_FORK_THROUGH_SEQUENCE = Number.MAX_SAFE_INTEGER;
export const ForkUserTaskInputSchema = z.strictObject({
  requestId: Id,
  taskId: Id,
  forkTaskId: Id,
  expectedRevision: z.number().int().min(1),
  /** Inclusive public-message boundary; zero inherits only the root. */
  throughSequence: z.number().int().min(0).max(MAX_FORK_THROUGH_SEQUENCE),
  budgetLimit: z.number().int().min(0).max(MAX_BUDGET_UNITS),
  goal: z.string().trim().min(1).max(8192).optional(),
  title: SessionTitleSchema.optional(),
});
export type ForkUserTaskInput = z.infer<typeof ForkUserTaskInputSchema>;
export const ForkLatestUserTaskInputSchema = ForkUserTaskInputSchema.pick({
  requestId: true,
  taskId: true,
  forkTaskId: true,
  title: true,
}).extend({
  boundary: z.literal('latest'),
  budgetLimit: ForkUserTaskInputSchema.shape.budgetLimit.optional(),
});
export const ForkUserTaskCommandSchema = z.union([
  ForkUserTaskInputSchema,
  ForkLatestUserTaskInputSchema,
]);
export interface TaskForkRecord {
  taskId: string;
  parentTaskId: string;
  parentRevision: number;
  throughSequence: number;
  sourceEventSequence: number;
  sourceArtifactHash: string;
  createdAt: string;
  inheritance: 'public-history-and-readonly-sources-v1';
}
export interface ForkUserTaskResult {
  view: TaskView;
  fork: TaskForkRecord;
}
