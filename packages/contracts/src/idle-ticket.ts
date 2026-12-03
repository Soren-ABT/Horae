import { z } from 'zod';
import { Id, Revision } from './user-task-shared.js';
import { UserRunMaxStepsSchema } from './user-task-commands.js';

export const OrchestrationFenceSchema = z.strictObject({
  inputVersion: Revision,
  contractVersion: Revision,
  authorizationVersion: Revision,
  ownerEpoch: Revision,
  runId: Id.nullable(),
});
export type OrchestrationFence = z.infer<typeof OrchestrationFenceSchema>;
const milliseconds = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const IdleTicketStateSchema = z.enum([
  'PENDING',
  'READY',
  'CONSUMED',
  'EXPIRED',
  'CANCELLED',
  'FAILED',
]);
export const IdleTicketSchema = z.strictObject({
  id: Id,
  taskId: Id,
  revision: Revision,
  fence: OrchestrationFenceSchema,
  state: IdleTicketStateSchema,
  reason: z.string().min(1).max(128).nullable(),
  autoStart: z.boolean(),
  prompt: z.string().trim().min(1).max(32768).nullable(),
  maxSteps: UserRunMaxStepsSchema,
  requestedAt: milliseconds,
  expiresAt: milliseconds,
  readyUntil: milliseconds.nullable(),
  readyLeaseMs: z.number().int().min(250).max(600_000),
  runId: Id.nullable(),
  inputHash: z.string().regex(/^[0-9a-f]{64}$/u),
});
export type IdleTicket = z.infer<typeof IdleTicketSchema>;

const query = { ticketId: Id };
export const IdleTicketCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('request'),
    ...query,
    taskId: Id,
    fence: OrchestrationFenceSchema,
    autoStart: z.boolean().default(true),
    maxSteps: UserRunMaxStepsSchema.default(8),
    prompt: IdleTicketSchema.shape.prompt.optional(),
    waitMs: z
      .number()
      .int()
      .min(250)
      .max(24 * 60 * 60_000)
      .default(60 * 60_000),
    readyLeaseMs: IdleTicketSchema.shape.readyLeaseMs.default(60_000),
  }),
  z.strictObject({ action: z.literal('get'), ...query }),
  z.strictObject({ action: z.literal('list'), taskId: Id.optional() }),
  z.strictObject({ action: z.literal('cancel'), ...query, expectedRevision: Revision }),
  z.strictObject({ action: z.literal('consume'), ...query, expectedRevision: Revision }),
]);
export type IdleTicketCommand = z.input<typeof IdleTicketCommandSchema>;
export type IdleTicketReply<C extends IdleTicketCommand> = C['action'] extends 'list'
  ? IdleTicket[]
  : IdleTicket;
export const IdleCapacitySchema = z.strictObject({
  capacity: z.number().int().min(1).max(128),
  localJobs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export const IdleTicketChangedSchema = z.strictObject({
  ticketId: Id,
  revision: Revision,
  state: IdleTicketStateSchema,
  runId: Id.nullable(),
  reason: IdleTicketSchema.shape.reason,
});
