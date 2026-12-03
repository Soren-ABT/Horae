import { Buffer } from 'node:buffer';
import { isAbsolute, relative, resolve } from 'node:path';
import { HoraeError } from '../../contracts/src/index.js';
import {
  HOST_EXEC_LIMITS,
  HostExecAllowlistSchema,
  HostExecArgumentsSchema,
  hostExecAllowlisted,
  hostExecEnvironment,
  hostExecutableName,
  type HostExecAllowlist,
} from '../../contracts/src/host-exec.js';

/**
 * Executables a host command may start without a shell. Entries are bare file
 * names; paths are rejected so a repository cannot shadow a system binary.
 */
export const DEFAULT_HOST_EXEC_ALLOWLIST: HostExecAllowlist = {
  version: 1,
  executables: ['git', 'node', 'rg', 'python'],
};

/** Anything that needs cmd.exe or PowerShell to launch is refused outright. */
const SHELL_EXTENSIONS = ['.cmd', '.bat', '.ps1', '.com', '.vbs', '.js'];

export interface HostExecPlan {
  argv: string[];
  exe: string;
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  env: Record<string, string>;
  stdin: string | null;
}

export interface HostExecPlanOptions {
  projectRoot: string;
  allowlist?: HostExecAllowlist;
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Validates a proposed host command and produces the exact inputs the runner
 * will spawn with. Pure: it never touches the filesystem or the process table.
 */
export function planHostExec(input: unknown, options: HostExecPlanOptions): HostExecPlan {
  const parsed = HostExecArgumentsSchema.safeParse(input);
  if (!parsed.success)
    throw new HoraeError(
      'HOST_EXEC_INVALID_CALL',
      parsed.error.issues[0]?.message ?? 'Invalid host command',
    );
  const call = parsed.data;
  if (!isAbsolute(options.projectRoot))
    throw new HoraeError('HOST_EXEC_INVALID_ROOT', 'Project root must be absolute');

  const argvBytes = Buffer.byteLength(call.argv.join('\u0000'), 'utf8');
  if (argvBytes > HOST_EXEC_LIMITS.argvBytes)
    throw new HoraeError('HOST_EXEC_ARGV_TOO_LARGE', 'Command line exceeds the byte limit');

  const argv0 = call.argv[0];
  if (argv0 === undefined)
    throw new HoraeError('HOST_EXEC_INVALID_CALL', 'A command needs at least one argument');
  if (argv0.includes('/') || argv0.includes('\\') || isAbsolute(argv0))
    throw new HoraeError('HOST_EXEC_PATH_FORBIDDEN', 'Commands must be bare executable names');
  const lower = argv0.toLowerCase();
  if (SHELL_EXTENSIONS.some((extension) => lower.endsWith(extension)))
    throw new HoraeError('HOST_EXEC_SHELL_REQUIRED', 'Shell and script launchers are refused');

  const allowlist = HostExecAllowlistSchema.safeParse(
    options.allowlist ?? DEFAULT_HOST_EXEC_ALLOWLIST,
  );
  if (!allowlist.success)
    throw new HoraeError('HOST_EXEC_INVALID_ALLOWLIST', 'Allowlist is malformed');
  if (!hostExecAllowlisted(argv0, allowlist.data))
    throw new HoraeError('HOST_EXEC_NOT_ALLOWLISTED', 'Executable is not on the host allowlist');

  const root = resolve(options.projectRoot);
  const cwd = resolve(root, call.cwd === '' ? '.' : call.cwd);
  const path = relative(root, cwd);
  if (path.startsWith('..') || isAbsolute(path))
    throw new HoraeError(
      'HOST_EXEC_CWD_OUTSIDE_ROOT',
      'Working directory escapes the project root',
    );

  return {
    argv: [...call.argv],
    exe: hostExecutableName(argv0),
    cwd,
    timeoutMs: call.timeoutMs,
    maxOutputBytes: call.maxOutputBytes,
    env: hostExecEnvironment(options.env ?? process.env),
    stdin: call.stdin ?? null,
  };
}

/** Stable identity for approval binding and receipts. */
export function hostExecIdentity(plan: HostExecPlan): string {
  return JSON.stringify({ argv: plan.argv, cwd: plan.cwd, timeoutMs: plan.timeoutMs });
}
