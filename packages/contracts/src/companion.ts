import { z } from 'zod';
import { Id, Revision } from './user-task-shared.js';
import { OrchestrationFenceSchema } from './idle-ticket.js';
import type { SessionInfo, SessionMessage, SessionSubmission } from './session-api.js';

const ms = z.number().int().nonnegative();
const epoch = ms.max(Number.MAX_SAFE_INTEGER);
export const CompanionSecretSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const access = z.enum(['observe', 'control']);
const task = { taskId: Id };
const label = z.string().trim().min(1).max(120);

export const CompanionTicketSchema = z.strictObject({
  id: Id,
  ...task,
  access,
  label,
  createdAt: ms,
  expiresAt: ms,
  deviceLifetimeMs: ms,
  state: z.enum(['OPEN', 'REDEEMED', 'REVOKED']),
});
export const CompanionDeviceSchema = z.strictObject({
  id: Id,
  ...task,
  access,
  label,
  createdAt: ms,
  expiresAt: ms,
  revokedAt: ms.nullable(),
});
export const CompanionLeaseSchema = z.strictObject({
  ...task,
  deviceId: Id.nullable(),
  epoch,
  changedAt: ms,
});
export type CompanionTicket = z.infer<typeof CompanionTicketSchema>;
export type CompanionDevice = z.infer<typeof CompanionDeviceSchema>;
export type CompanionLease = z.infer<typeof CompanionLeaseSchema>;

export const CompanionAdminCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('pair'),
    ...task,
    access: access.default('observe'),
    label: label.default('Remote device'),
    ticketMs: ms
      .min(1000)
      .max(15 * 60_000)
      .default(5 * 60_000),
    deviceMs: ms
      .min(10_000)
      .max(7 * 24 * 60 * 60_000)
      .default(12 * 60 * 60_000),
  }),
  z.strictObject({ action: z.literal('list'), ...task }),
  z.strictObject({ action: z.literal('revoke'), ...task, deviceId: Id }),
  z.strictObject({ action: z.literal('revoke_pair'), ...task, ticketId: Id }),
  z.strictObject({ action: z.literal('take_local'), ...task, expectedControlEpoch: epoch }),
]);
export type CompanionAdminCommand = z.input<typeof CompanionAdminCommandSchema>;
export type CompanionAdminList = {
  tickets: CompanionTicket[];
  devices: CompanionDevice[];
  lease: CompanionLease;
};
export type CompanionAdminReply<C extends CompanionAdminCommand> = C['action'] extends 'pair'
  ? { code: string; ticket: CompanionTicket }
  : C['action'] extends 'list'
    ? CompanionAdminList
    : C['action'] extends 'revoke'
      ? CompanionDevice
      : C['action'] extends 'revoke_pair'
        ? CompanionTicket
        : CompanionLease;

const attempt = { token: CompanionSecretSchema };
const controls = { ...attempt, expectedControlEpoch: epoch };
const request = { requestId: Id, ...controls };
export const CompanionDeviceCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('redeem'), code: CompanionSecretSchema }),
  z.strictObject({ action: z.literal('view'), ...attempt, after: ms.default(0) }),
  z.strictObject({ action: z.literal('take'), ...controls }),
  z.strictObject({
    action: z.literal('submit'),
    ...request,
    prompt: z.string().trim().min(1).max(32768),
    fence: OrchestrationFenceSchema,
    intent: z.enum(['ADVANCE', 'QUEUE', 'INTERRUPT']).default('ADVANCE'),
    maxSteps: z.number().int().min(1).max(200).default(16),
  }),
  z.strictObject({
    action: z.literal('stop'),
    ...request,
    runId: Id,
    ownerEpoch: Revision,
    mode: z.enum(['PAUSE', 'INTERRUPT']),
  }),
  z.strictObject({ action: z.literal('resume'), ...request, runId: Id, revision: Revision }),
]);
export type CompanionDeviceCommand = z.input<typeof CompanionDeviceCommandSchema>;
export interface CompanionView {
  device: CompanionDevice;
  lease: CompanionLease;
  session: SessionInfo;
  messages: SessionMessage[];
  cursor: number;
  hasMore: boolean;
}
export type CompanionDeviceReply<C extends CompanionDeviceCommand> = C['action'] extends 'redeem'
  ? { token: string; device: CompanionDevice }
  : C['action'] extends 'view'
    ? CompanionView
    : C['action'] extends 'take'
      ? CompanionLease
      : C['action'] extends 'submit'
        ? SessionSubmission
        : SessionInfo;
export const CompanionChangedSchema = z.strictObject({
  ...task,
  deviceId: Id.nullable(),
  epoch,
  change: z.enum(['PAIRED', 'TICKET_REVOKED', 'DEVICE_REVOKED', 'CONTROL_MOVED']),
});
