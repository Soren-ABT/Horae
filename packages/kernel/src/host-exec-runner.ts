import { runHostProcess } from '../../host/src/process.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import { HoraeError } from '../../contracts/src/index.js';
import type { HostExecRecord } from '../../contracts/src/host-exec.js';
import { HostExecAuthority } from './host-exec-state.js';
import { planHostExec, type HostExecPlan, type HostExecPlanOptions } from './host-exec-policy.js';

export interface HostExecRunInput {
  taskId: string;
  ownerEpoch: number;
  operationId: string;
  /** Raw arguments; the policy validates them before anything is admitted. */
  call: unknown;
}

const now = (): string => new Date().toISOString();

/** Live aborts, keyed by record id, so a user can stop a long command. */
const running = new Map<string, AbortController>();

/** Returns false when the command already settled; revoking a grant is not an error. */
export function cancelHostExec(recordId: string): boolean {
  const controller = running.get(recordId);
  if (!controller) return false;
  controller.abort();
  return true;
}

/** Live output is memory-only; once settled the artifacts are authoritative. */
const LIVE_LIMIT = 64 * 1024;
const liveOutput = new Map<string, string>();

export function hostExecOutput(recordId: string): { text: string; live: boolean } {
  const text = liveOutput.get(recordId);
  return text === undefined ? { text: '', live: false } : { text, live: true };
}

/**
 * Executes one host command: validate, admit, run, persist artifacts, settle.
 * The record exists before the process does, so a crash mid-run leaves ADMITTED
 * or RUNNING rather than a silently missing command.
 */
export class HostExecRunner {
  constructor(
    private readonly authority: HostExecAuthority,
    private readonly artifacts: ArtifactStore,
    private readonly options: HostExecPlanOptions,
  ) {}

  /** Admission and validation happen synchronously; the process runs afterwards. */
  start(
    input: HostExecRunInput,
    signal?: AbortSignal,
  ): { record: HostExecRecord; done: Promise<HostExecRecord> } {
    const plan = planHostExec(input.call, this.options);
    const admitted = this.authority.admit({
      taskId: input.taskId,
      ownerEpoch: input.ownerEpoch,
      operationId: input.operationId,
      argv: plan.argv,
      cwd: plan.cwd,
      at: now(),
    });
    if (admitted.status !== 'ADMITTED')
      return { record: admitted, done: Promise.resolve(admitted) };
    this.authority.start(admitted.id, now());
    const controller = new AbortController();
    running.set(admitted.id, controller);
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    return {
      record: this.authority.get(admitted.id),
      done: this.execute(admitted.id, plan, controller.signal),
    };
  }

  async run(input: HostExecRunInput, signal?: AbortSignal): Promise<HostExecRecord> {
    return this.start(input, signal).done;
  }

  private async execute(
    id: string,
    plan: HostExecPlan,
    signal: AbortSignal,
  ): Promise<HostExecRecord> {
    try {
      return await this.runProcess(id, plan, signal);
    } finally {
      running.delete(id);
      liveOutput.delete(id);
    }
  }

  private async runProcess(
    id: string,
    plan: HostExecPlan,
    signal: AbortSignal,
  ): Promise<HostExecRecord> {
    const outcome = await runHostProcess(
      {
        exe: plan.exe,
        argv: plan.argv,
        cwd: plan.cwd,
        env: plan.env,
        timeoutMs: plan.timeoutMs,
        maxOutputBytes: plan.maxOutputBytes,
        stdin: plan.stdin,
      },
      {
        signal,
        onChunk: ({ text }) => {
          const current = liveOutput.get(id) ?? '';
          if (current.length >= LIVE_LIMIT) return;
          liveOutput.set(id, (current + text).slice(0, LIVE_LIMIT));
        },
      },
    );

    const stdout = outcome.bytes > 0 ? this.artifacts.put(outcome.stdout) : null;
    const stderrBytes = Buffer.byteLength(outcome.stderr, 'utf8');
    const stderr = stderrBytes > 0 ? this.artifacts.put(outcome.stderr) : null;
    const status = this.statusOf(outcome, signal);
    const reason =
      outcome.spawnError ?? (outcome.timedOut ? 'timeout' : signal?.aborted ? 'cancelled' : null);

    try {
      return this.authority.finish(id, {
        status,
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        stdoutArtifact: stdout?.hash ?? null,
        stderrArtifact: stderr?.hash ?? null,
        truncated: outcome.truncated,
        bytes: stdout?.size ?? 0,
        reason,
        at: now(),
      });
    } catch (error) {
      if (error instanceof HoraeError && error.code === 'HOST_EXEC_TRANSITION')
        return this.authority.get(id);
      throw error;
    }
  }

  private statusOf(
    outcome: { exitCode: number | null; timedOut: boolean; spawnError: string | null },
    signal: AbortSignal | undefined,
  ): 'EXITED' | 'FAILED' | 'CANCELLED' {
    if (outcome.spawnError) return 'FAILED';
    if (outcome.timedOut || signal?.aborted) return 'CANCELLED';
    return outcome.exitCode === 0 ? 'EXITED' : 'FAILED';
  }
}
