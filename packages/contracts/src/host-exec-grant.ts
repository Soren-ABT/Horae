import { WireIdentifierSchema as Id, RevisionSchema as Revision } from './protocol-primitives.js';
import { z } from 'zod';
import { HostExecArgvSchema, HostExecRecordSchema } from './host-exec.js';

export const HOST_EXEC_POLICY_VERSION = 'host-exec-v1' as const;

/** A host command root is an explicitly granted absolute directory. */
export const HostExecRootSchema = z
  .string()
  .min(3)
  .max(4_096)
  .refine((value) => !value.includes('\0'), 'NUL is not allowed')
  .refine((value) => !value.startsWith('\\\\'), 'UNC roots are not allowed');

export const EnableHostExecInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: Revision,
  rootPath: HostExecRootSchema,
});
export type EnableHostExecInput = z.infer<typeof EnableHostExecInputSchema>;

export const RevokeHostExecInputSchema = z.strictObject({
  taskId: Id,
  expectedRevision: Revision,
});
export type RevokeHostExecInput = z.infer<typeof RevokeHostExecInputSchema>;

export const HOST_EXEC_VIEW_LIMIT = 100;

export const GetHostExecInputSchema = z.strictObject({
  taskId: Id,
  limit: z.number().int().min(1).max(HOST_EXEC_VIEW_LIMIT).default(20),
});
export type GetHostExecInput = z.infer<typeof GetHostExecInputSchema>;

export const HostExecGrantSchema = z.strictObject({
  taskId: Id,
  rootPath: z.string().min(1).max(4_096),
  authorizationVersion: Revision,
  state: z.enum(['ACTIVE', 'REVOKED']),
  policyVersion: z.literal(HOST_EXEC_POLICY_VERSION),
});
export type HostExecGrant = z.infer<typeof HostExecGrantSchema>;

export const CancelHostExecInputSchema = z.strictObject({
  taskId: Id,
  recordId: Id,
});
export type CancelHostExecInput = z.infer<typeof CancelHostExecInputSchema>;

export const RunHostExecInputSchema = z.strictObject({
  taskId: Id,
  operationId: Id,
  argv: HostExecArgvSchema,
  cwd: z.string().max(1_024).default(''),
  timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
  maxOutputBytes: z.number().int().min(1_024).max(1_048_576).optional(),
  stdin: z.string().max(65_536).optional(),
});
export type RunHostExecInput = z.infer<typeof RunHostExecInputSchema>;

export const UserHostExecViewSchema = z.strictObject({
  taskId: Id,
  policyVersion: z.literal(HOST_EXEC_POLICY_VERSION),
  grant: HostExecGrantSchema.nullable(),
  records: z.array(HostExecRecordSchema),
});
export type UserHostExecView = z.infer<typeof UserHostExecViewSchema>;
