import { z } from 'zod';
import { IdentifierSchema } from './index.js';
import { HostExecArgvSchema } from './host-exec.js';
import { ProjectPathSchema } from './project.js';

export const NativeSandboxQuerySchema = z.strictObject({
  revisionHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  argv: HostExecArgvSchema.refine(
    (argv) => new TextEncoder().encode(argv.join('\0')).length <= 32768,
  ),
  cwd: z.union([ProjectPathSchema, z.literal('.')]).default('.'),
  access: z.enum(['READ_ONLY', 'WORKSPACE_WRITE']).default('READ_ONLY'),
  timeoutMs: z.number().int().min(1000).max(120_000).default(30_000),
  maxOutputBytes: z.number().int().min(1024).max(262_144).default(65_536),
  stdin: z.string().max(16_384).optional(),
  exportPaths: z.array(ProjectPathSchema).max(16).default([]),
});
export const NativeSandboxInputSchema = z.strictObject({
  taskId: IdentifierSchema,
  query: NativeSandboxQuerySchema,
});
export type NativeSandboxQuery = z.input<typeof NativeSandboxQuerySchema>;
export type NativeSandboxInput = z.infer<typeof NativeSandboxInputSchema>;

export interface NativeSandboxResult {
  taskId: string;
  revisionHash: string;
  mechanism: 'appcontainer' | 'bubblewrap' | 'seatbelt';
  launchConfirmed: boolean;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputTruncated: boolean;
  durationMs: number;
  files: {
    path: string;
    status: 'EXPORTED' | 'MISSING' | 'TOO_LARGE' | 'UNSAFE';
    bytes?: number;
    sha256?: string;
    dataBase64?: string;
  }[];
}
