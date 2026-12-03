import type { ScheduledRun, ScheduledTaskView } from '../../contracts/src/scheduled-task.js';
import type { UserRunRecord, UserTaskView } from '../../contracts/src/user-task.js';
import type { KernelClient } from '../../kernel/src/index.js';
import { scheduledRunOutcome } from '../../kernel/src/scheduled-run-outcome.js';

export async function readScheduledExecutionOutcome(
  client: KernelClient,
  taskId: string,
  runId: string,
) {
  const current = await client.request<UserTaskView | null>('control.userTask', { taskId });
  if (!current) return { status: 'FAILED', code: 'TASK_MISSING' } as const;
  if (current.run && current.run.id !== runId) {
    await client.request('control.scheduledReconcile', {});
    return null;
  }
  return scheduledRunOutcome({ task: current.view.task, run: current.run });
}

export async function pauseScheduledAfterFailure(client: KernelClient, id: string): Promise<void> {
  const current = await client
    .request<ScheduledTaskView>('control.scheduledGet', { id })
    .catch(() => null);
  if (current?.state !== 'ACTIVE') return;
  await client
    .request('control.scheduledPause', { id, expectedRevision: current.revision })
    .catch(() => {});
}

/** The actor fences the deadline first, then the owner aborts the matching in-flight request. */
export function watchScheduledDeadline(
  client: KernelClient,
  run: UserRunRecord,
  interrupt: () => void,
): () => void {
  if (!run.scheduledDeadline) return () => {};
  const deadline = Date.parse(run.scheduledDeadline.at);
  let timer: ReturnType<typeof setTimeout>;
  const arm = () => {
    timer = setTimeout(
      () => {
        if (Date.now() < deadline) arm();
        else void client.request('control.scheduledReconcile', {}).then(interrupt, interrupt);
      },
      Math.max(0, deadline - Date.now()),
    );
    timer.unref();
  };
  arm();
  return () => clearTimeout(timer);
}

interface ScheduledDispatchPorts {
  scan(): Promise<ScheduledRun[]>;
  runningIds(): Iterable<string>;
  dispatch(run: ScheduledRun): Promise<void>;
  changed(): void;
  maxConcurrent: number;
}

/** Owns polling and launches until another supervisor has accepted their tasks. */
export class ScheduledCoordinator {
  private timer: ReturnType<typeof setInterval> | undefined;
  private pass: Promise<void> | undefined;
  private readonly launching = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(private readonly ports: ScheduledDispatchPorts) {}

  start(intervalMs: number): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.wake(), intervalMs);
    this.timer.unref?.();
    void this.wake();
  }

  wake(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.pass) return this.pass;
    const work = this.scan().catch(() => {
      // Persistence/transport failures leave original run identities for the next pass.
    });
    this.pass = work;
    void work.then(() => {
      this.pass = undefined;
    });
    return work;
  }

  private async scan(): Promise<void> {
    const pending = await this.ports.scan();
    for (const run of pending) {
      if (this.stopped) break;
      const owned = new Set([...this.ports.runningIds(), ...this.launching.keys()]);
      if (owned.has(run.id)) continue;
      if (owned.size >= this.ports.maxConcurrent) break;
      const work = Promise.resolve()
        .then(async () => {
          if (!this.stopped) await this.ports.dispatch(run);
        })
        .catch(() => {
          // A lost acknowledgement remains durable debt, never a fresh identity.
        })
        .finally(() => {
          this.launching.delete(run.id);
        });
      this.launching.set(run.id, work);
    }
    this.ports.changed();
  }

  stopAdmitting(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async drain(): Promise<void> {
    // scan may be awaiting the actor and register launches before it returns.
    if (this.pass) await this.pass;
    while (this.launching.size) await Promise.allSettled([...this.launching.values()]);
  }
}
