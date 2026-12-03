import { z } from 'zod';
import { ModelGetSchema } from './model-execution.js';

/** Additive read cursor. Forward and latest retain their original defaults and result shape. */
export const GetUserTaskInputSchema = z
  .strictObject({
    taskId: ModelGetSchema.shape.taskId,
    afterSequence: z.number().int().min(0).default(0),
    beforeSequence: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).max(20).default(20),
    latest: z.boolean().default(false),
  })
  .refine((input) => !input.latest || input.afterSequence === 0, {
    message: 'Latest public messages cannot be combined with an explicit positive sequence cursor',
    path: ['afterSequence'],
  })
  .refine(
    (input) => input.beforeSequence === undefined || (!input.latest && input.afterSequence === 0),
    {
      message: 'An older public page cannot be combined with latest or a forward cursor',
      path: ['beforeSequence'],
    },
  );
