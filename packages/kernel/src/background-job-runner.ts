import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { HoraeError } from '../../contracts/src/index.js';
import type { BackgroundJobRecord } from '../../contracts/src/background-job.js';
import { planHostExec, type HostExecPlanOptions } from './host-exec-policy.js';
import type { JobAuthority } from './background-jobs.js';

export interface JobProcessOutcome {
  exitCode: number | null;
  signal: string | null;
  error: string | null;
  durationMs: number;
}

export interface JobProcessHandle {
  pid: number;
  done: Promise<JobProcessOutcome>;
  /** Best-effort tree kill. Death is proved by `done` or by a liveness check. */
  kill(): void;
}

export interface JobLaunchRequest {
  exe: string;
  argv: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  logPath: string;
  timeoutMs: number;
}

/** One narrow interface, so tests can prove job semantics without a process. */
export interface JobLauncher {
  launch(request: JobLaunchRequest): JobProcessHandle;
}

const KILL_GRACE_MS = 2_000;

/** Kills the whole tree: a background command usually owns grandchildren. */
export function killJobTree(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) return;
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
 * Default launcher: a detached process whose stdout and stderr go to the durable
 * log file.
 *
 * No pipe is involved, so the process does not depend on the kernel staying
 * alive to drain output. That is what makes a job outlive its turn, its task and
 * the kernel process; the cost is that an exit observed by someone else is not
 * visible here, which is exactly why reconciliation never invents one.
 */
export const spawnJobLauncher: JobLauncher = {
  launch(request) {
    const handle = fs.openSync(request.logPath, 'a', 0o600);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(request.exe, request.argv.slice(1), {
        cwd: request.cwd,
        env: { ...request.env },
        shell: false,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', handle, handle],
      });
    } catch (error) {
      fs.closeSync(handle);
      throw error;
    }
    fs.closeSync(handle);
    const startedAt = Date.now();
    let settled = false;
    const done = new Promise<JobProcessOutcome>((resolve) => {
      const settle = (outcome: Omit<JobProcessOutcome, 'durationMs'>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ...outcome, durationMs: Date.now() - startedAt });
      };
      child.on('error', (error) => {
        settle({ exitCode: null, signal: null, error: error.message });
      });
      child.on('close', (code, signal) => {
        settle({ exitCode: code, signal: signal ?? null, error: null });
      });
      const timer = setTimeout(() => {
        // The record keeps RUNNING until the process actually reports an exit;
        // the bound is applied by the caller killing the tree.
      }, request.timeoutMs);
      timer.unref?.();
    });
    return {
      pid: child.pid ?? 0,
      done,
      kill: () => killJobTree(child.pid),
    };
  },
};

const defaultAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

export interface StartBackgroundJob {
  taskId: string;
  ownerEpoch: number;
  operationId: string;
  /** Raw tool arguments; the host-exec policy validates them before admission. */
  call: unknown;
  plan: HostExecPlanOptions;
}

/**
 * Drives a job from admission to settlement.
 *
 * Order is load-bearing and follows the dispatch rule: the durable record and
 * the budget reservation are committed *before* the process is spawned, so an
 * at-most-once start leaves evidence even if the kernel dies in the gap. The
 * reverse order would let a process run with no record at all.
 */
export class BackgroundJobRunner {
  private readonly live = new Map<
    string,
    { handle: JobProcessHandle; done: Promise<BackgroundJobRecord> }
  >();
  private readonly adoptedWatch = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly authority: JobAuthority,
    private readonly options: {
      launcher?: JobLauncher;
      alive?: (pid: number) => boolean;
      pollMs?: number;
      now?: () => string;
    } = {},
  ) {}

  private get launcher(): JobLauncher {
    return this.options.launcher ?? spawnJobLauncher;
  }

  private get alive(): (pid: number) => boolean {
    return this.options.alive ?? defaultAlive;
  }

  private get clock(): () => string {
    return this.options.now ?? (() => new Date().toISOString());
  }

  private get pollMs(): number {
    return this.options.pollMs ?? 1_000;
  }

  start(input: StartBackgroundJob): {
    record: BackgroundJobRecord;
    done: Promise<BackgroundJobRecord>;
  } {
    const plan = planHostExec(input.call, input.plan);
    const { record: admitted, created } = this.authority.registerOnce(
      {
        taskId: input.taskId,
        ownerEpoch: input.ownerEpoch,
        operationId: input.operationId,
        argv: plan.argv,
        cwd: plan.cwd,
        timeoutMs: plan.timeoutMs,
        maxOutputBytes: plan.maxOutputBytes,
        at: this.clock(),
      },
      this.alive,
    );
    // At-most-once: an existing record may already own an unrecorded process, so
    // only the call that created the record may start one.
    if (!created || admitted.status !== 'RUNNING' || admitted.pid !== null)
      return {
        record: admitted,
        done: this.live.get(admitted.id)?.done ?? Promise.resolve(admitted),
      };
    let logPath: string;
    try {
      logPath = this.authority.prepareLog(admitted.id);
    } catch (error) {
      return {
        record: this.settleQuietly(admitted.id, {
          status: 'FAILED',
          reason: 'JOB_LOG_UNAVAILABLE: ' + messageOf(error),
          durationMs: 0,
        }),
        done: Promise.resolve(this.authority.get(admitted.id)),
      };
    }
    let handle: JobProcessHandle;
    try {
      handle = this.launcher.launch({
        exe: plan.exe,
        argv: plan.argv,
        cwd: plan.cwd,
        env: plan.env,
        logPath,
        timeoutMs: plan.timeoutMs,
      });
    } catch (error) {
      return {
        record: this.settleQuietly(admitted.id, {
          status: 'FAILED',
          reason: 'SPAWN_FAILED: ' + messageOf(error),
          durationMs: 0,
        }),
        done: Promise.resolve(this.authority.get(admitted.id)),
      };
    }
    const record =
      handle.pid > 0 ? this.authority.launch(admitted.id, handle.pid, this.clock()) : admitted;
    const done = this.observe(record, handle);
    this.live.set(record.id, { handle, done });
    return { record, done };
  }

  private observe(
    admitted: BackgroundJobRecord,
    handle: JobProcessHandle,
  ): Promise<BackgroundJobRecord> {
    let truncated = false;
    const timer = setTimeout(() => {
      // The bound is a request to stop, not a settlement: only the close event
      // proves the process ended, so a hung child never becomes COMPLETED here.
      try {
        this.authority.stop(admitted.id, 'JOB_TIMEOUT', this.clock());
        handle.kill();
      } catch {
        // A closed owner cannot prove an exit or settle a job.
      }
    }, admitted.timeoutMs);
    timer.unref?.();
    const monitor = setInterval(() => {
      try {
        if (this.authority.logSize(admitted.id) > admitted.maxOutputBytes) {
          truncated = true;
          clearInterval(monitor);
          this.authority.stop(admitted.id, 'OUTPUT_LIMIT', this.clock());
          handle.kill();
        }
      } catch {
        /* the log is a bound, not evidence; a read failure cannot settle a job */
      }
    }, 250);
    monitor.unref?.();
    return handle.done
      .then(
        (outcome) => {
          const current = this.authority.get(admitted.id);
          // A fast process can exceed the output ceiling and finish between polls.
          truncated ||= this.authority.logSize(admitted.id) > admitted.maxOutputBytes;
          const stopRequested = current.status === 'STOPPING';
          const status = truncated
            ? 'FAILED'
            : outcome.error
              ? 'FAILED'
              : stopRequested
                ? 'KILLED'
                : outcome.exitCode === 0
                  ? 'COMPLETED'
                  : 'FAILED';
          return this.settleQuietly(admitted.id, {
            status,
            exitCode: outcome.exitCode,
            signal: outcome.signal,
            reason: truncated
              ? 'OUTPUT_LIMIT'
              : (outcome.error ?? (stopRequested ? current.stopCause : null)),
            truncated,
            durationMs: outcome.durationMs,
          });
        },
        (error: unknown) =>
          this.authority.orphan(admitted.id, 'RUNNER_FAILED: ' + messageOf(error), this.clock()),
      )
      .finally(() => {
        clearInterval(monitor);
        clearTimeout(timer);
        this.live.delete(admitted.id);
      });
  }

  /**
   * Stop one job.
   *
   * The record moves to STOPPING first; a live child then reports its own exit
   * and settles exactly once. A recovered numeric pid alone cannot identify
   * the same process after restart, so never signal it or assert that it died.
   */
  async stop(
    taskId: string,
    jobId: string,
    cause = 'USER_CANCELLED',
  ): Promise<BackgroundJobRecord> {
    const record = this.authority.get(jobId);
    if (record.taskId !== taskId)
      throw new HoraeError('BACKGROUND_JOB_NOT_FOUND', 'Background job belongs to another task');
    if (['COMPLETED', 'FAILED', 'KILLED', 'UNKNOWN'].includes(record.status)) return record;
    const stopping = this.authority.stop(jobId, cause, this.clock());
    const live = this.live.get(jobId);
    if (live) {
      live.handle.kill();
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          live.done,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, KILL_GRACE_MS);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      return this.authority.get(jobId);
    }
    clearInterval(this.adoptedWatch.get(jobId));
    this.adoptedWatch.delete(jobId);
    return this.authority.orphan(
      jobId,
      stopping.pid === null ? 'NO_PROCESS_IDENTITY' : 'PROCESS_IDENTITY_UNVERIFIED',
      this.clock(),
    );
  }

  /**
   * Adopt the jobs a previous kernel left behind.
   *
   * A live process keeps RUNNING and is watched only for liveness: without its
   * child handle no exit code exists, so its eventual end is recorded as UNKNOWN
   * (no settlement) rather than a fabricated success.
   */
  reconcile(): { adopted: BackgroundJobRecord[]; orphaned: BackgroundJobRecord[] } {
    const result = this.authority.reconcile({
      alive: this.alive,
      owned: (id) => this.live.has(id),
    });
    for (const record of result.adopted) {
      if (record.pid === null || this.adoptedWatch.has(record.id)) continue;
      const timer = setInterval(() => {
        try {
          if (this.alive(record.pid!)) {
            const expired =
              Date.parse(this.clock()) - Date.parse(record.startedAt) >= record.timeoutMs;
            const exceeded = this.authority.logSize(record.id) > record.maxOutputBytes;
            if (!expired && !exceeded) return;
            this.authority.stop(record.id, exceeded ? 'OUTPUT_LIMIT' : 'JOB_TIMEOUT', this.clock());
            this.authority.orphan(record.id, 'PROCESS_IDENTITY_UNVERIFIED', this.clock());
          } else {
            this.authority.orphan(record.id, 'ADOPTED_EXIT_UNOBSERVED', this.clock());
          }
        } catch {
          /* an unavailable owner cannot verify the process */
        }
        clearInterval(timer);
        this.adoptedWatch.delete(record.id);
      }, this.pollMs);
      timer.unref?.();
      this.adoptedWatch.set(record.id, timer);
    }
    return result;
  }

  logSize(jobId: string): number {
    return this.authority.logSize(jobId);
  }

  private settleQuietly(
    id: string,
    outcome: Parameters<JobAuthority['settle']>[1],
  ): BackgroundJobRecord {
    try {
      return this.authority.settle(id, { ...outcome, at: this.clock() });
    } catch {
      // A concurrent reconcile may have decided the outcome is unprovable, or
      // another observer may already have settled it. Both are final facts.
      return this.authority.get(id);
    }
  }
}

function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 2_048);
}
