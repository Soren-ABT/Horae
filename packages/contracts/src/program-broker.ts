import { z } from 'zod';
export const LEGACY_PROGRAM_TOOLS = [
  'objects.list',
  'objects.read',
  'objects.assess',
  'tools.discover',
] as const;
export const PROGRAM_TOOL_NAMES = [
  ...LEGACY_PROGRAM_TOOLS,
  'workspace.list',
  'workspace.read',
  'workspace.search',
  'program.state.get',
  'program.state.put',
] as const;
export const PROGRAM_BROKER_LIMITS = {
  requests: 32,
  lineBytes: 65536,
  wireBytes: 4 * 1048576,
  responseBytes: 40000,
} as const;
const binding = z.enum(PROGRAM_TOOL_NAMES);
const namespace = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9._-]+$/u);
export const ProgramBrokerPolicySchema = z
  .strictObject({
    bindings: z
      .array(binding)
      .min(1)
      .max(PROGRAM_TOOL_NAMES.length)
      .refine((v) => new Set(v).size === v.length),
    maxRequests: z
      .number()
      .int()
      .min(1)
      .max(PROGRAM_BROKER_LIMITS.requests)
      .default(PROGRAM_BROKER_LIMITS.requests),
    maxRequestBytes: z
      .number()
      .int()
      .min(256)
      .max(PROGRAM_BROKER_LIMITS.lineBytes)
      .default(PROGRAM_BROKER_LIMITS.lineBytes),
    maxResponseBytes: z
      .number()
      .int()
      .min(512)
      .max(PROGRAM_BROKER_LIMITS.responseBytes)
      .default(PROGRAM_BROKER_LIMITS.responseBytes),
    maxTotalBytes: z
      .number()
      .int()
      .min(1024)
      .max(PROGRAM_BROKER_LIMITS.wireBytes)
      .default(PROGRAM_BROKER_LIMITS.wireBytes),
    deadlineMs: z.number().int().min(250).max(600_000).optional(),
    stateNamespace: namespace.optional(),
  })
  .refine(
    (v) =>
      v.bindings.some((name) => name.startsWith('program.state.')) ===
      (v.stateNamespace !== undefined),
    'State bindings require a named owner namespace',
  );
export const ProgramBrokerConfigSchema = z.union([z.boolean(), ProgramBrokerPolicySchema]);
export type ProgramBrokerConfig = z.infer<typeof ProgramBrokerConfigSchema>;
export const ProgramStateGetSchema = z.strictObject({ key: namespace });
export const ProgramStatePutSchema = ProgramStateGetSchema.extend({
  expectedRevision: z.number().int().positive().nullable(),
  value: z.unknown(),
});
export const ProgramBrokerUsageSchema = z.strictObject({
  taskId: z.string(),
  jobId: z.string(),
  requests: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
export function programBrokerPolicy(config: ProgramBrokerConfig) {
  return typeof config === 'object'
    ? config
    : {
        bindings: [...LEGACY_PROGRAM_TOOLS],
        maxRequests: PROGRAM_BROKER_LIMITS.requests,
        maxRequestBytes: PROGRAM_BROKER_LIMITS.lineBytes,
        maxResponseBytes: PROGRAM_BROKER_LIMITS.responseBytes,
        maxTotalBytes: PROGRAM_BROKER_LIMITS.wireBytes,
        deadlineMs: undefined,
        stateNamespace: undefined,
      };
}
export const ProgramBrokerRequestSchema = z.strictObject({
  programJobId: z.string().min(1).max(128),
  localRequestId: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9._-]+$/),
  toolId: binding,
  toolVersion: z.literal(1),
  args: z.unknown(),
  dependencies: z
    .array(
      z.strictObject({
        objectId: z.string().min(1).max(128),
        version: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .max(16),
});
export type ProgramBrokerRequest = z.infer<typeof ProgramBrokerRequestSchema>;
export interface ProgramBrokerResponse {
  localRequestId: string;
  status: 'SETTLED' | 'REJECTED';
  result?: unknown;
  receiptHash?: string;
  reason?: string;
  executor?: 'workspace' | 'program-state';
}
