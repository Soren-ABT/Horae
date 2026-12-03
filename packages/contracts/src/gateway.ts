import { z } from 'zod';
import { JsonValueSchema } from './index.js';
import { Id, Revision } from './user-task-shared.js';

const ms = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const peer = z.string().regex(/^[A-Za-z0-9_.:@-]{1,128}$/u);
const secret = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[\x21-\x7e]+$/u);
const snowflake = z.string().regex(/^\d{1,20}$/u);
const telegramChat = z.string().regex(/^-?\d{1,18}$/u);
const prompt = z.string().trim().min(1).max(16000);
const trigger = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('session'),
    modelEntryId: Id.optional(),
    maxSteps: z.number().int().min(1).max(50).default(8),
  }),
  z.strictObject({
    kind: z.literal('workflow'),
    definitionId: Id,
    revision: Revision,
    parameters: z.record(z.string().max(64), JsonValueSchema).default({}),
    textParameter: z
      .string()
      .regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/u)
      .nullable()
      .default(null),
  }),
]);
const identity = {
  users: z.array(peer).min(1).max(64),
};
const platform = z.discriminatedUnion('platform', [
  z.strictObject({ platform: z.literal('webhook'), ...identity, source: peer }),
  z.strictObject({ platform: z.literal('telegram'), ...identity, chatId: telegramChat }),
  z.strictObject({ platform: z.literal('slack'), ...identity, teamId: peer, channelId: peer }),
  z.strictObject({
    platform: z.literal('discord'),
    ...identity,
    applicationId: snowflake,
    guildId: snowflake,
    channelId: snowflake,
    command: z
      .string()
      .regex(/^[a-z0-9_-]{1,32}$/u)
      .default('horae'),
  }),
]);
const destination = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('event') }),
  z.strictObject({ kind: z.literal('telegram'), chatId: telegramChat }),
  z.strictObject({ kind: z.literal('slack'), channelId: peer }),
  z.strictObject({ kind: z.literal('discord'), channelId: snowflake }),
]);
const schedule = z.strictObject({
  scheduleId: Id,
  destination: z.strictObject({
    platform: z.enum(['telegram', 'slack', 'discord']),
    conversationId: peer,
  }),
});
export const GatewayConfigSchema = z.strictObject({
  id: Id,
  source: platform.nullable(),
  trigger: trigger.nullable(),
  reply: z.boolean().default(false),
  schedules: z.array(schedule).max(24).default([]),
});
export const GatewayCredentialsSchema = z.strictObject({
  signature: secret.optional(),
  telegram: secret.regex(/^\d+:[A-Za-z0-9_-]+$/u).optional(),
  slack: secret.optional(),
  discord: secret.optional(),
});
export const GatewayAdminCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('configure'),
    config: GatewayConfigSchema,
    expectedRevision: Revision.nullable(),
    credentials: GatewayCredentialsSchema,
  }),
  z.strictObject({ action: z.literal('disable'), routeId: Id, expectedRevision: Revision }),
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('get'), routeId: Id }),
  z.strictObject({
    action: z.literal('receipts'),
    routeId: Id,
    after: ms.default(0),
    limit: z.number().int().min(1).max(64).default(20),
  }),
  z.strictObject({
    action: z.literal('retry'),
    id: Id,
    expectedRevision: Revision,
    acknowledgeUnknown: z.boolean().default(false),
  }),
]);
export const GatewayRouteSchema = GatewayConfigSchema.extend({
  revision: Revision,
  active: z.boolean(),
  credentialRef: Id,
  updatedAt: ms,
});
export const GatewayEventSchema = z.strictObject({
  eventId: peer,
  userId: peer,
  conversationId: peer,
  text: prompt,
  threadId: peer.nullable().default(null),
  interactionRef: Id.nullable().default(null),
  expiresAt: ms.nullable().default(null),
});
export const GatewayDestinationSchema = destination;
export const GatewayReceiptSchema = z.strictObject({
  id: Id,
  sequence: ms,
  routeId: Id,
  routeRevision: Revision,
  revision: Revision,
  event: GatewayEventSchema.nullable(),
  scheduleId: Id.nullable(),
  identityHash: z.string().regex(/^[0-9a-f]{64}$/u),
  state: z.enum([
    'QUEUED',
    'WATCHING',
    'READY',
    'SENDING',
    'DELIVERED',
    'FAILED',
    'UNKNOWN',
    'COMPLETE',
  ]),
  destination: destination.nullable(),
  taskId: Id.nullable(),
  runId: Id.nullable(),
  workflowId: Id.nullable(),
  output: z.string().max(16384).nullable(),
  externalId: z.string().max(256).nullable(),
  reason: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{1,80}$/u)
    .nullable(),
  attempts: ms,
  nextAttemptAt: ms,
  ownerEpoch: ms.nullable(),
  createdAt: ms,
  updatedAt: ms,
});
export type GatewayCredentials = z.infer<typeof GatewayCredentialsSchema>;
export type GatewayRoute = z.infer<typeof GatewayRouteSchema>;
export type GatewayReceipt = z.infer<typeof GatewayReceiptSchema>;
export type GatewayRouteView = Omit<GatewayRoute, 'credentialRef'>;
export type GatewayReceiptView = Omit<GatewayReceipt, 'event' | 'identityHash' | 'ownerEpoch'> & {
  author: { eventId: string; userId: string; conversationId: string } | null;
};
export type GatewayAdminCommand = z.input<typeof GatewayAdminCommandSchema>;
export type GatewayAdminReply<C extends GatewayAdminCommand> = C['action'] extends 'list'
  ? GatewayRouteView[]
  : C['action'] extends 'receipts'
    ? { receipts: GatewayReceiptView[]; next: number }
    : C['action'] extends 'retry'
      ? GatewayReceiptView
      : GatewayRouteView;
