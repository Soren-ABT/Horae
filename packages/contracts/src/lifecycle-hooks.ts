import { z } from 'zod';
import { LifecycleStageSchema, PluginIdSchema } from './extensions.js';
import { Hash, Id, Revision } from './user-task-shared.js';

export const LifecycleEventSchema = z
  .strictObject({
    taskId: Id,
    runId: Id,
    stage: LifecycleStageSchema,
    inputVersion: Revision,
    requestId: Id.optional(),
  })
  .refine(
    (event) =>
      (event.stage === 'before-tool' || event.stage === 'after-tool') === !!event.requestId,
  );
export type LifecycleEvent = z.infer<typeof LifecycleEventSchema>;
export const PluginHookResultSchema = z.discriminatedUnion('decision', [
  z.strictObject({ decision: z.literal('continue') }),
  z.strictObject({ decision: z.literal('veto'), reason: z.string().trim().min(1).max(256) }),
]);
export const PluginHookRunSchema = z.strictObject({
  id: Hash,
  taskId: Id,
  event: LifecycleEventSchema,
  authorizationVersion: Revision,
  pluginId: PluginIdSchema,
  projectId: Id.nullable(),
  packageHash: Hash,
  lockRevision: Revision,
  hook: PluginIdSchema,
  status: z.enum(['RUNNING', 'CONTINUED', 'VETOED', 'FAILED', 'TIMED_OUT']),
});
export const SettlePluginHookSchema = z.strictObject({
  id: Hash,
  result: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('SUCCEEDED'), output: PluginHookResultSchema }),
    z.strictObject({ status: z.enum(['FAILED', 'TIMED_OUT']) }),
  ]),
});
export type PluginHookRun = z.infer<typeof PluginHookRunSchema>;
export const PluginToolHookVetoSchema = PluginHookRunSchema.pick({
  id: true,
  taskId: true,
  pluginId: true,
  projectId: true,
  packageHash: true,
  lockRevision: true,
  authorizationVersion: true,
}).extend({
  inputVersion: Revision,
  reason: z.string().min(1).max(256),
});
