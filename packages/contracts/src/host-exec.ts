import { IdentifierSchema, RevisionSchema } from './protocol-primitives.js';
import { z } from 'zod';

/**
 * Bounded host command execution. The model may only propose a command; the
 * kernel decides whether it runs, under which project root, and with which
 * environment. Nothing here spawns a process.
 */
export const HOST_EXEC_LIMITS = Object.freeze({
  argv: 64,
  argvBytes: 4_096,
  minTimeoutMs: 1_000,
  defaultTimeoutMs: 120_000,
  maxTimeoutMs: 600_000,
  minOutputBytes: 1_024,
  defaultOutputBytes: 65_536,
  maxOutputBytes: 1_048_576,
  stdinBytes: 65_536,
  listed: 100,
  allowlist: 64,
});

/** Only these environment variables reach a host command. Everything else is dropped. */
export const HOST_EXEC_ENV_ALLOWLIST = Object.freeze([
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
]);

/** Defence in depth: a permitted name that still looks like a secret is dropped. */
export const HOST_EXEC_ENV_SECRET_PATTERN = /KEY|TOKEN|SECRET|PASSWD|PASSWORD|CREDENTIAL|AUTH/i;

/** Working directory is always relative to the bound project root. */
export const HostExecCwdSchema = z
  .string()
  .max(1_024)
  .refine((value) => !value.includes('\0'), 'NUL is not allowed')
  .refine((value) => !value.includes(':'), 'Drive-relative paths are not allowed')
  .refine((value) => !value.startsWith('\\\\'), 'UNC paths are not allowed')
  .refine((value) => !/^[A-Za-z]:/.test(value), 'Absolute paths are not allowed')
  .refine(
    (value) => value.split(/[\\/]/).every((segment) => segment !== '..'),
    'Parent traversal is not allowed',
  );

export const HostExecArgvSchema = z
  .array(
    z
      .string()
      .max(4_096)
      .refine((value) => !value.includes('\0'), 'NUL in argv'),
  )
  .min(1)
  .max(HOST_EXEC_LIMITS.argv)
  .refine((argv) => !!argv[0], 'Expected a nonempty executable name');

export const HostExecArgumentsSchema = z.strictObject({
  argv: HostExecArgvSchema,
  cwd: HostExecCwdSchema,
  timeoutMs: z
    .number()
    .int()
    .min(HOST_EXEC_LIMITS.minTimeoutMs)
    .max(HOST_EXEC_LIMITS.maxTimeoutMs)
    .default(HOST_EXEC_LIMITS.defaultTimeoutMs),
  maxOutputBytes: z
    .number()
    .int()
    .min(HOST_EXEC_LIMITS.minOutputBytes)
    .max(HOST_EXEC_LIMITS.maxOutputBytes)
    .default(HOST_EXEC_LIMITS.defaultOutputBytes),
  stdin: z.string().max(HOST_EXEC_LIMITS.stdinBytes).optional(),
});
export type HostExecArguments = z.infer<typeof HostExecArgumentsSchema>;

export const HostExecCallSchema = HostExecArgumentsSchema.extend({
  name: z.literal('host.exec'),
});
export type HostExecCall = z.infer<typeof HostExecCallSchema>;

export const HOST_EXEC_STATUSES = [
  'ADMITTED',
  'RUNNING',
  'EXITED',
  'FAILED',
  'CANCELLED',
  'UNKNOWN',
] as const;
export const HostExecStatusSchema = z.enum(HOST_EXEC_STATUSES);
export type HostExecStatus = z.infer<typeof HostExecStatusSchema>;

export const HostExecRecordSchema = z.strictObject({
  id: IdentifierSchema,
  taskId: IdentifierSchema,
  ownerEpoch: RevisionSchema,
  operationId: IdentifierSchema,
  argvHash: z.string().regex(/^[a-f0-9]{64}$/),
  argv: z.array(z.string()).min(1).max(HOST_EXEC_LIMITS.argv),
  cwd: z.string(),
  status: HostExecStatusSchema,
  exitCode: z.number().int().nullable(),
  signal: z.string().max(64).nullable(),
  stdoutArtifact: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  stderrArtifact: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  truncated: z.boolean(),
  bytes: z.number().int().min(0),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  reason: z.string().max(2_048).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HostExecRecord = z.infer<typeof HostExecRecordSchema>;

export const HostExecAllowlistSchema = z.strictObject({
  version: z.literal(1),
  executables: z
    .array(z.string().regex(/^[A-Za-z0-9._-]{1,64}$/))
    .min(1)
    .max(HOST_EXEC_LIMITS.allowlist),
});
export type HostExecAllowlist = z.infer<typeof HostExecAllowlistSchema>;

/** Trimmed executable name used for allowlist matching; never the path. */
export function hostExecutableName(argv0: string): string {
  const base = argv0.split(/[\\/]/).at(-1) ?? argv0;
  return base.toLowerCase().replace(/\.exe$/, '');
}

export function hostExecAllowlisted(argv0: string, allowlist: HostExecAllowlist): boolean {
  const name = hostExecutableName(argv0);
  return allowlist.executables.some((entry) => entry.toLowerCase().replace(/\.exe$/, '') === name);
}

/** Builds the child environment. Unknown and secret-looking keys are dropped. */
export function hostExecEnvironment(
  source: Readonly<Record<string, string | undefined>>,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const result: Record<string, string> = {};
  const allowed = new Set(HOST_EXEC_ENV_ALLOWLIST.map((name) => name.toUpperCase()));
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (!allowed.has(key.toUpperCase())) continue;
    if (HOST_EXEC_ENV_SECRET_PATTERN.test(key)) continue;
    result[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (HOST_EXEC_ENV_SECRET_PATTERN.test(key)) continue;
    result[key] = value;
  }
  return result;
}
