import type { UserClusterView } from '../../contracts/src/cluster.js';
import type { UserTaskView } from '../../contracts/src/user-task.js';
import { KernelClient, type TaskView } from '../../kernel/src/index.js';
import { scopeExecutionKey } from '../../kernel/src/runtime-liveness.js';
import {
  runClusterScope,
  clusterScopeRunnable,
  type ClusterScopeRunOptions,
} from '../../kernel/src/cluster-runner.js';

interface WorkerHandle {
  taskId: string;
  planId: string;
  scopeId: string;
  epoch: number;
  ownerEpoch: number;
  inputVersion: number;
  controller: AbortController;
  work: Promise<void>;
}
export interface ClusterSupervisorOptions {
  execution: () => Omit<ClusterScopeRunOptions, 'signal'>;
  rootRunning: (taskId: string) => boolean;
  resumeRoot: (view: TaskView, runId: string) => void;
  observeReasoning?: (taskId: string) => Promise<void>;
  changed: () => void;
  failed?: (error: unknown, scopeId: string | null) => void;
}

/** Host scheduling only. All readiness, capabilities, costs and turn issuance remain in the actor. */
export class ClusterSupervisor {
  private readonly watchers = new Map<string, Promise<void>>();
  private readonly workers = new Map<string, WorkerHandle>();
  private readonly wakeups = new Set<string>();
  private readonly sleepers = new Map<string, () => void>();
  private eventVersion = 0;
  private readonly rootWakeKeys = new Map<string, string>();
  private readonly unsubscribe: () => void;
  private admitting = true;
  constructor(
    private readonly client: KernelClient,
    private readonly dataDir: string,
    private readonly options: ClusterSupervisorOptions,
  ) {
    this.unsubscribe = client.onEvents(() => {
      this.eventVersion++;
      for (const wake of this.sleepers.values()) wake();
    });
  }
  private waitForChange(taskId: string, version: number): Promise<void> {
    if (version !== this.eventVersion) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.sleepers.delete(taskId);
        resolve();
      };
      // Recovery scan also covers a host crash between commit and notification.
      const timer = setTimeout(wake, 1000);
      this.sleepers.set(taskId, wake);
    });
  }

  start(taskId: string): void {
    if (!this.admitting) return;
    if (this.watchers.has(taskId)) {
      this.wakeups.add(taskId);
      this.sleepers.get(taskId)?.();
      return;
    }
    const work = this.watch(taskId)
      .catch((error) => {
        // Actor/transport failures do not authorize replacement requests.
        this.options.failed?.(error, null);
        this.options.changed();
      })
      .finally(() => {
        this.watchers.delete(taskId);
        if (this.wakeups.delete(taskId)) this.start(taskId);
      });
    this.watchers.set(taskId, work);
  }

  abortOwner(taskId: string, ownerEpoch: number): void {
    for (const worker of this.workers.values())
      if (worker.taskId === taskId && worker.ownerEpoch === ownerEpoch) worker.controller.abort();
  }

  abortThrough(taskId: string, inputVersion: number, inclusive: boolean): void {
    for (const worker of this.workers.values())
      if (
        worker.taskId === taskId &&
        (inclusive ? worker.inputVersion <= inputVersion : worker.inputVersion < inputVersion)
      )
        worker.controller.abort();
  }

  stopAdmitting(): void {
    this.admitting = false;
    this.unsubscribe();
    for (const wake of this.sleepers.values()) wake();
  }
  async drain(): Promise<void> {
    while (this.watchers.size || this.workers.size)
      await Promise.allSettled([
        ...this.watchers.values(),
        ...[...this.workers.values()].map((worker) => worker.work),
      ]);
  }

  private async watch(taskId: string): Promise<void> {
    let lastSequence = -1;
    for (;;) {
      const eventVersion = this.eventVersion;
      const [cluster, current] = await Promise.all([
        this.client.request<UserClusterView>('control.userCluster', { taskId, limit: 1 }),
        this.client.request<UserTaskView | null>('control.userTask', { taskId, limit: 1 }),
      ]);
      const plan = cluster.plan;
      await this.options.observeReasoning?.(taskId);
      const owned = [...this.workers.values()].filter((item) => item.taskId === taskId);
      for (const handle of owned) {
        const scope = cluster.scopes.find((item) => item.id === handle.scopeId);
        if (
          !current ||
          !plan ||
          plan.id !== handle.planId ||
          scope?.epoch !== handle.epoch ||
          ['CANCELLED', 'CLOSED'].includes(scope.state) ||
          ['CANCELLED', 'ACCEPTED'].includes(current.view.task.status) ||
          current.view.task.inputVersion !== handle.inputVersion ||
          current.view.task.ownerEpoch !== handle.ownerEpoch
        )
          handle.controller.abort();
      }
      if (cluster.eventSequence !== lastSequence) {
        lastSequence = cluster.eventSequence;
        this.options.changed();
      }
      if (!this.admitting || !current) return;
      if (['DRAINING', 'BLOCKED'].includes(current.runtime?.architectureSwitch?.state ?? '')) {
        await this.waitForChange(taskId, eventVersion);
        continue;
      }
      if (
        current.runtime?.architectureSwitch?.state === 'COMMITTED' &&
        current.run?.state === 'ACTIVE' &&
        (!plan || plan.state !== 'ACTIVE')
      ) {
        if (this.options.rootRunning(taskId)) {
          await this.waitForChange(taskId, eventVersion);
          continue;
        }
        this.options.resumeRoot(current.view, current.run.id);
        return;
      }
      if (!plan || plan.state !== 'ACTIVE') return;
      if (['CANCELLED', 'ACCEPTED'].includes(current.view.task.status)) return;
      // A persisted configuration is not an execution authorization. Pause/restart cannot auto-run.
      if (current.run?.state !== 'ACTIVE') return;
      let runnable = false;
      const order = new Map(
        (cluster.dispatchOrder ?? []).map((item, index) => [item.scopeId, index]),
      );
      for (const scope of [...cluster.scopes].sort(
        (a, b) =>
          (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
          (order.get(b.id) ?? Number.MAX_SAFE_INTEGER),
      )) {
        if (!clusterScopeRunnable(scope)) continue;
        runnable = true;
        const key = scopeExecutionKey(taskId, plan.id, scope.id, scope.epoch);
        if (this.workers.has(key)) continue;
        const controller = new AbortController();
        const handle: WorkerHandle = {
          taskId,
          planId: plan.id,
          scopeId: scope.id,
          epoch: scope.epoch,
          ownerEpoch: current.view.task.ownerEpoch,
          inputVersion: current.view.task.inputVersion,
          controller,
          work: Promise.resolve(),
        };
        const work = runClusterScope(
          this.client,
          this.dataDir,
          taskId,
          plan.id,
          scope.id,
          scope.epoch,
          {
            ...this.options.execution(),
            signal: controller.signal,
            changed: this.options.changed,
          },
        )
          .catch((error) => {
            this.options.failed?.(error, scope.id);
          })
          .finally(() => {
            if (this.workers.get(key) === handle) this.workers.delete(key);
            this.options.changed();
          });
        handle.work = work;
        this.workers.set(key, handle);
      }
      const wakeKey = `${current.run.id}:${current.view.task.ownerEpoch}:${current.view.task.revision}:${cluster.eventSequence}`;
      if (
        cluster.rootReady &&
        !this.options.rootRunning(taskId) &&
        this.rootWakeKeys.get(taskId) !== wakeKey
      ) {
        this.rootWakeKeys.set(taskId, wakeKey);
        this.options.resumeRoot(current.view, current.run.id);
      }
      const active = [...this.workers.values()].some((item) => item.taskId === taskId);
      if (!runnable && !active && !this.options.rootRunning(taskId)) return;
      await this.waitForChange(taskId, eventVersion);
    }
  }
}
