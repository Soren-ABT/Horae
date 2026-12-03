import { spawn } from 'node:child_process';

/** Exactly what the policy produced: no shell, no PATH mutation, no inherited environment. */
export interface HostProcessPlan {
  exe: string;
  argv: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  timeoutMs: number;
  maxOutputBytes: number;
  stdin: string | Buffer | null;
}

export interface HostProcessOutcome {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  bytes: number;
  timedOut: boolean;
  durationMs: number;
  spawnError: string | null;
}

const KILL_GRACE_MS = 2_000;

/** Kills the whole tree: a spawned compiler usually owns grandchildren. */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.on('error', () => {
      /* best effort: the direct child is still signalled below */
    });
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

/**
 * Runs one host command with bounded output and a hard timeout. Every failure
 * mode resolves with an outcome instead of rejecting, so the kernel can persist
 * an exact fact for each case.
 */
export function runHostProcess(
  plan: HostProcessPlan,
  options: {
    signal?: AbortSignal;
    /** Receives every chunk as it arrives so a caller can show live output. */
    onChunk?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void;
  } = {},
): Promise<HostProcessOutcome> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let grandchildGrace: NodeJS.Timeout | undefined;

    const append = (target: Buffer[], chunk: Buffer, stream: 'stdout' | 'stderr'): void => {
      if (bytes >= plan.maxOutputBytes) {
        truncated = true;
        return;
      }
      const room = plan.maxOutputBytes - bytes;
      const slice = chunk.length <= room ? chunk : chunk.subarray(0, room);
      if (slice.length < chunk.length) truncated = true;
      target.push(slice);
      bytes += slice.length;
      if (options.onChunk) {
        try {
          options.onChunk({ stream, text: slice.toString('utf8') });
        } catch {
          /* observers cannot break the run */
        }
      }
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(plan.exe, plan.argv.slice(1), {
        cwd: plan.cwd,
        env: { ...plan.env },
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        truncated: false,
        bytes: 0,
        timedOut: false,
        durationMs: 0,
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const settle = (outcome: Partial<HostProcessOutcome>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (grandchildGrace) clearTimeout(grandchildGrace);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({
        exitCode: outcome.exitCode ?? null,
        signal: outcome.signal ?? null,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        truncated,
        bytes,
        timedOut,
        durationMs: Date.now() - startedAt,
        spawnError: outcome.spawnError ?? null,
      });
    };

    const stop = (): void => {
      killTree(child.pid);
      // Keep draining for a moment so a fast exit is reported exactly.
      grandchildGrace = setTimeout(() => settle({}), KILL_GRACE_MS);
      grandchildGrace.unref?.();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, plan.timeoutMs);
    timer.unref?.();

    const onAbort = (): void => {
      stop();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => append(stdout, chunk, 'stdout'));
    child.stderr?.on('data', (chunk: Buffer) => append(stderr, chunk, 'stderr'));
    child.stdin?.on('error', () => {});
    child.on('error', (error) => {
      settle({ spawnError: error.message });
    });
    child.on('close', (code, signal) => {
      settle({ exitCode: code, signal: signal ?? null });
    });

    if (plan.stdin === null) child.stdin?.end();
    else child.stdin?.end(plan.stdin);
  });
}
