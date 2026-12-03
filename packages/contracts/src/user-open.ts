import { z } from 'zod';
import { ModelGetSchema } from './model-execution.js';
import { CreateUserTaskInputSchema } from './user-task.js';
import { UserRunMaxStepsSchema } from './user-task-commands.js';
import { DomainModeSchema } from './modes.js';
import { ModeSchema } from './index.js';
import { AttachmentSelectionsSchema } from './attachments.js';
import { InitialMcpGrantSchema } from './mcp-registry.js';
const Id = ModelGetSchema.shape.taskId;
/** A terminal decision under the original first-send request identity, never an absent ACK. */
export const UserOpenRefusalSchema = z.strictObject({
  kind: z.literal('user-open-refusal'),
  requestId: Id,
  taskId: Id,
  code: z.enum([
    'PROJECT_VERSION_CONFLICT',
    'PROJECT_NOT_FOUND',
    'ATTACHMENT_INVALID',
    'ATTACHMENT_LIMIT',
    'REASONING_PRESET_NOT_ROOT',
    'RESOURCE_VERSION_CONFLICT',
    'LEGACY_TASK_WRITE_RETIRED',
    'RESOURCE_POOL_EMPTY',
    'ROLE_POOL_UNAVAILABLE',
    'LOCKED_MODEL_UNAVAILABLE',
    'RESOURCE_REVOKED',
    'INVALID_MODEL_PARAMETERS',
  ]),
  createdAt: z.number().int().nonnegative(),
});
export type UserOpenRefusal = z.infer<typeof UserOpenRefusalSchema>;

/** Resource-based first send has its own receipt identity; historical presets are not rewritten. */
export const CreateAndStartResourceTaskInputSchema = z
  .strictObject({
    requestId: Id,
    taskId: Id,
    goal: z.string().trim().min(1).max(32768),
    title: CreateUserTaskInputSchema.shape.title,
    hardConstraints: CreateUserTaskInputSchema.shape.hardConstraints.optional(),
    mode: DomainModeSchema.default('general'),
    projectId: Id.optional(),
    projectRevision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
    attachments: AttachmentSelectionsSchema.optional(),
    initialMcpGrants: z
      .array(InitialMcpGrantSchema)
      .max(16)
      .refine((grants) => new Set(grants.map(({ serverId }) => serverId)).size === grants.length)
      .optional(),
    expectedResourcesRevision: z.number().int().min(0).optional(),
    strategy: z.enum(['SINGLE', 'ULTRA']).optional(),
    executorPool: z.enum(['LARGE_EXECUTOR', 'SMALL_EXECUTOR']).optional(),
    pinnedModelEntryId: Id.nullable().optional(),
    extraReview: z.boolean().optional(),
    autoReasoning: z.boolean().optional(),
    runMaxSteps: UserRunMaxStepsSchema.optional(),
  })
  .refine((value) => value.projectRevision === undefined || value.projectId !== undefined, {
    message: 'Project revision requires a project ID',
    path: ['projectRevision'],
  });
export type CreateAndStartResourceTaskInput = z.infer<typeof CreateAndStartResourceTaskInputSchema>;
export const RefreshTaskModelResourcesInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: z.number().int().min(1),
  expectedResourcesRevision: z.number().int().min(0),
});
export const TaskResourceHandoffInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: z.number().int().min(1),
  modelEntryId: Id,
  mode: DomainModeSchema.optional(),
  reason: z.string().trim().min(1).max(2048),
});

export const CreateAndStartUserTaskInputSchema = z
  .strictObject({
    requestId: Id,
    taskId: Id,
    presetId: Id,
    presetRevision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    goal: z.string().trim().min(1).max(32768),
    hardConstraints: CreateUserTaskInputSchema.shape.hardConstraints.optional(),
    mode: DomainModeSchema.optional(),
    projectId: Id.optional(),
    projectRevision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
    attachments: AttachmentSelectionsSchema.optional(),
  })
  .refine((value) => value.projectRevision === undefined || value.projectId !== undefined, {
    message: 'Project revision requires a project ID',
    path: ['projectRevision'],
  });

/** Historical transport identity only. Fresh writes must use CreateAndStartUserTaskInputSchema. */
export const UserOpenReplayInputSchema = z
  .strictObject({
    ...CreateAndStartUserTaskInputSchema.shape,
    // Validation of a historical transport identity must not normalize its payload.
    goal: z
      .string()
      .min(1)
      .max(32768)
      .refine((value) => value.trim().length > 0),
    hardConstraints: z
      .array(
        z.strictObject({
          id: Id,
          text: z
            .string()
            .min(1)
            .max(8192)
            .refine((value) => value.trim().length > 0),
        }),
      )
      .max(32)
      .optional(),
    mode: ModeSchema.optional(),
  })
  .refine((value) => value.projectRevision === undefined || value.projectId !== undefined, {
    message: 'Project revision requires a project ID',
    path: ['projectRevision'],
  });
