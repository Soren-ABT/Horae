import { z } from 'zod';
import { IdentifierSchema } from './index.js';
import {
  NetFetchInputSchema,
  NetFetchRecordSchema,
  NetFetchResultSchema,
  NetFetchAttemptSummarySchema,
  RunNetFetchInputSchema,
} from './net.js';

export const PrepareNetFetchInputSchema = RunNetFetchInputSchema.required({ operationId: true });
export const NetFetchAttemptSchema = z.strictObject({
  version: z.literal(1),
  id: IdentifierSchema,
  taskId: IdentifierSchema,
  inputHash: z.string().regex(/^[a-f0-9]{64}$/),
  request: NetFetchInputSchema,
  domains: z.array(z.string()),
  inputVersion: z.number().int().positive(),
  contractVersion: z.number().int().positive(),
  authorizationVersion: z.number().int().positive(),
  ownerEpoch: z.number().int().positive(),
  state: NetFetchAttemptSummarySchema.shape.state,
  dispatchToken: z.string().uuid().nullable(),
  processOwnerEpoch: z.number().int().positive().nullable(),
  settlementHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  reason: z.string().max(128).nullable(),
  result: NetFetchRecordSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type NetFetchAttempt = z.infer<typeof NetFetchAttemptSchema>;
export const GetNetFetchAttemptInputSchema = z.strictObject({ id: IdentifierSchema });
export const ReleaseNetFetchInputSchema = z.strictObject({
  id: IdentifierSchema,
  token: z.string().uuid(),
});
export const SettleNetFetchInputSchema = z.strictObject({
  id: IdentifierSchema,
  token: z.string().uuid(),
  outcome: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('RESULT'), result: NetFetchResultSchema }),
    z.strictObject({ kind: z.literal('UNKNOWN'), reason: z.string().min(1).max(128) }),
  ]),
});
export type NetFetchSettlement = z.infer<typeof SettleNetFetchInputSchema>;
export interface NetFetchAdmission {
  attempt: NetFetchAttempt | null;
  record: z.infer<typeof NetFetchRecordSchema> | null;
}
export interface NetFetchRelease {
  released: boolean;
  attempt: NetFetchAttempt;
}
