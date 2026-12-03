import { findTaskRun } from './task-run-record.js';
import { createHash } from 'node:crypto';
import { canonicalJson, type Task } from '../../contracts/src/index.js';
import {
  LifecycleEventSchema,
  PluginHookRunSchema,
  PluginToolHookVetoSchema,
  SettlePluginHookSchema,
  type LifecycleEvent,
  type PluginHookRun,
} from '../../contracts/src/lifecycle-hooks.js';
import type { UserMessageRecord, UserToolRequest } from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import {
  activePluginLocks,
  pluginLock,
  readPluginPackage,
  taskPluginProject,
} from './extensions.js';

const HOOK_RUN = 'plugin-hook-run';
const TOOL_VETO = 'plugin-tool-hook-veto';
type Reads = Pick<Store, 'getRecord'>;
export interface ClaimedPluginHook extends PluginHookRun {
  module: string;
  input: unknown;
}

function currentLock(
  store: Reads,
  record: Pick<PluginHookRun, 'projectId' | 'pluginId' | 'packageHash' | 'lockRevision'>,
) {
  const lock = pluginLock(store, record);
  return (
    lock?.enabled &&
    lock.revision === record.lockRevision &&
    lock.active?.packageHash === record.packageHash &&
    lock.active.permissions.includes('hooks')
  );
}

export function lifecycleVeto(store: Reads, task: Task, request: UserToolRequest): boolean {
  const raw = store.getRecord(TOOL_VETO, request.id);
  if (!raw) return false;
  const observation = PluginToolHookVetoSchema.parse(raw);
  return (
    observation.taskId === task.id &&
    observation.authorizationVersion === task.authorizationVersion &&
    observation.inputVersion === task.inputVersion &&
    (!observation.projectId || taskPluginProject(store, task) === observation.projectId) &&
    !!currentLock(store, observation)
  );
}

export class LifecycleHooks {
  constructor(
    private readonly store: Store,
    private readonly artifacts: ArtifactStore,
    private readonly owner: { id: string; epoch: number },
    private readonly task: (id: string) => Task,
  ) {}

  claim(raw: unknown): ClaimedPluginHook[] {
    const event = LifecycleEventSchema.parse(raw);
    return this.write(() => {
      const task = this.task(event.taskId);
      const locks = activePluginLocks(this.store, taskPluginProject(this.store, task), 'hooks');
      if (!locks.length) return [];
      const input = this.input(event, task);
      if (!input) return [];
      const claims: ClaimedPluginHook[] = [];
      for (const { pluginId, projectId, active, revision } of locks) {
        const packageHash = active!.packageHash;
        const pkg = readPluginPackage(this.artifacts, packageHash);
        for (const hook of pkg.hooks.filter(({ stage }) => stage === event.stage)) {
          if (claims.length >= 8) return claims;
          const identity =
            event.requestId ??
            (event.stage === 'prompt'
              ? event.inputVersion
              : event.stage === 'stop'
                ? event.runId
                : 'session');
          const id = createHash('sha256')
            .update(
              canonicalJson([task.id, event.stage, identity, pluginId, packageHash, hook.name]),
            )
            .digest('hex');
          if (this.store.getRecord(HOOK_RUN, id) !== undefined) continue;
          const saved = PluginHookRunSchema.parse({
            id,
            taskId: task.id,
            event,
            authorizationVersion: task.authorizationVersion,
            pluginId,
            projectId,
            packageHash,
            hook: hook.name,
            lockRevision: revision,
            status: 'RUNNING',
          });
          this.store.putRecord(HOOK_RUN, id, saved);
          claims.push({ ...saved, input, module: hook.module });
        }
      }
      return claims;
    });
  }

  settle(raw: unknown): boolean {
    const { id, result } = SettlePluginHookSchema.parse(raw);
    return this.write(() => {
      const raw = this.store.getRecord(HOOK_RUN, id);
      if (!raw) return false;
      const prior = PluginHookRunSchema.parse(raw);
      if (prior.status !== 'RUNNING') return false;
      const { event } = prior;
      const reason =
        result.status === 'SUCCEEDED' &&
        result.output.decision === 'veto' &&
        event.stage === 'before-tool'
          ? result.output.reason
          : null;
      const status =
        result.status === 'SUCCEEDED' ? (reason ? 'VETOED' : 'CONTINUED') : result.status;
      if (reason && currentLock(this.store, prior) && event.requestId) {
        const task = this.task(event.taskId);
        const request = this.store.getRecord<UserToolRequest>('user-tool-request', event.requestId);
        if (
          request?.state === 'QUEUED' &&
          request.taskId === task.id &&
          prior.authorizationVersion === task.authorizationVersion &&
          event.inputVersion === task.inputVersion
        )
          this.store.putRecord(
            TOOL_VETO,
            event.requestId,
            PluginToolHookVetoSchema.parse({
              id,
              taskId: prior.taskId,
              pluginId: prior.pluginId,
              projectId: prior.projectId,
              packageHash: prior.packageHash,
              lockRevision: prior.lockRevision,
              authorizationVersion: prior.authorizationVersion,
              inputVersion: event.inputVersion,
              reason,
            }),
          );
      }
      this.store.putRecord(HOOK_RUN, id, { ...prior, status });
      this.store.appendEvent({
        taskId: prior.taskId,
        type: 'PluginHookObserved',
        payload: {
          id,
          stage: event.stage,
          pluginId: prior.pluginId,
          hook: prior.hook,
          requestId: event.requestId ?? null,
          status,
        },
      });
      return true;
    });
  }

  private input(event: LifecycleEvent, task: Task): unknown {
    const run = findTaskRun(this.store, task.id, event.runId);
    if (!run || event.inputVersion !== task.inputVersion) return null;
    const base = {
      ...event,
      mode: task.mode,
      reason: run.reason,
      authorizationVersion: task.authorizationVersion,
    };
    if (event.requestId) {
      const request = this.store.getRecord<UserToolRequest>('user-tool-request', event.requestId);
      if (
        !request ||
        request.taskId !== task.id ||
        request.inputVersion !== task.inputVersion ||
        request.authorizationVersion !== task.authorizationVersion
      )
        return null;
      if (
        event.stage === 'before-tool'
          ? request.state !== 'QUEUED'
          : !['SUCCEEDED', 'FAILED', 'STALE'].includes(request.state)
      )
        return null;
      return {
        ...base,
        tool: request.call,
        state: request.state,
        resultStatus: request.resultStatus,
      };
    }
    if (event.stage !== 'prompt') return base;
    const message = this.store
      .listTaskRecords<UserMessageRecord>('user-message', task.id, 10_001)
      .filter((item) => item.role === 'user' && item.inputVersion === task.inputVersion)
      .sort((a, b) => b.sequence - a.sequence)[0];
    const text = message ? this.artifacts.read(message.artifactHash).toString('utf8') : task.title;
    return { ...base, prompt: text.slice(0, 32_768) };
  }

  private write<T>(action: () => T): T {
    return this.store.transaction(() => {
      this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
      return action();
    });
  }
}
