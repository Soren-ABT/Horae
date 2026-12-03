import { createHash } from 'node:crypto';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  NET_LIMITS,
  NET_POLICY_VERSION,
  NetFetchRecordSchema,
  type NetFetchAttemptSummary,
  type UserNetworkView,
} from '../../contracts/src/net.js';
import {
  PrepareNetFetchInputSchema,
  NetFetchAttemptSchema,
  GetNetFetchAttemptInputSchema,
  ReleaseNetFetchInputSchema,
  SettleNetFetchInputSchema,
  type NetFetchAttempt,
  type NetFetchAdmission,
  type NetFetchRelease,
} from '../../contracts/src/net-operation.js';
import { readNetGrant, putNetFetch, listNetFetches } from './net-state.js';
import { assertFetchTarget } from './net-policy.js';

const KIND = 'net-fetch-attempt';

/** Preserve complete schema validation without retaining all historical result envelopes in JS. */
function* attempts(store: Store): Generator<NetFetchAttempt> {
  for (const row of store.db
    .prepare("SELECT json FROM records WHERE kind='net-fetch-attempt' ORDER BY id")
    .iterate() as Iterable<{ json: string }>)
    yield NetFetchAttemptSchema.parse(JSON.parse(row.json));
}
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
export function netFetchIdentity(operationId: string): string {
  return operationId.length <= 124 ? `net-${operationId}` : `net-${hash(operationId)}`;
}
export function netFetchAttempts(
  store: Store,
  taskId: string,
  limit: number,
): NetFetchAttemptSummary[] {
  return store.listTaskRecords<unknown>(KIND, taskId, limit).map((raw) => {
    const value = NetFetchAttemptSchema.parse(raw);
    return {
      id: value.id,
      taskId: value.taskId,
      url: value.request.url,
      state: value.state,
      reason: value.reason,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
    };
  });
}

export function readUserNetwork(store: Store, taskId: string, limit: number): UserNetworkView {
  return {
    taskId,
    policyVersion: NET_POLICY_VERSION,
    grant: readNetGrant(store, taskId),
    fetches: listNetFetches(store, taskId, limit),
    attempts: netFetchAttempts(store, taskId, limit),
  };
}

/** Actor-owned network ledger. Every method is synchronous; external I/O lives in control. */
export class NetOperationAuthority {
  constructor(
    private readonly store: Store,
    private readonly artifacts: ArtifactStore,
    private readonly owner: { id: string; epoch: number },
  ) {}

  private write<T>(run: () => T): T {
    return this.store.transaction(() => {
      this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
      return run();
    });
  }
  private get(id: string): NetFetchAttempt {
    const raw = this.store.getRecord(KIND, id);
    if (!raw) throw new HoraeError('NET_ATTEMPT_NOT_FOUND', 'No network attempt exists');
    return NetFetchAttemptSchema.parse(raw);
  }
  private put(value: NetFetchAttempt): NetFetchAttempt {
    const parsed = NetFetchAttemptSchema.parse({ ...value, updatedAt: new Date().toISOString() });
    this.store.putRecord(KIND, parsed.id, parsed);
    this.store.appendEvent({
      taskId: parsed.taskId,
      type: 'NetworkFetchStateChanged',
      payload: { attemptId: parsed.id, state: parsed.state, reason: parsed.reason },
    });
    return parsed;
  }
  private authorized(taskId: string): Task {
    const task = this.store.getRecord<Task>('task', taskId);
    const grant = readNetGrant(this.store, taskId);
    if (!task || ['CANCELLED', 'ACCEPTED'].includes(task.status))
      throw new HoraeError('TASK_STOPPED', 'Task cannot start network execution');
    if (!task.allowedCapabilities.includes('net.fetch') || grant?.state !== 'ACTIVE')
      throw new HoraeError('NET_NOT_GRANTED', 'Network access is not enabled for this task');
    if (grant.authorizationVersion !== task.authorizationVersion)
      throw new HoraeError('NET_GRANT_STALE', 'Network authorization changed');
    return task;
  }
  private current(attempt: NetFetchAttempt): boolean {
    try {
      const task = this.authorized(attempt.taskId),
        grant = readNetGrant(this.store, task.id)!;
      return (
        task.inputVersion === attempt.inputVersion &&
        task.contractVersion === attempt.contractVersion &&
        task.authorizationVersion === attempt.authorizationVersion &&
        task.ownerEpoch === attempt.ownerEpoch &&
        canonicalJson(grant.domains) === canonicalJson(attempt.domains)
      );
    } catch {
      return false;
    }
  }
  inspect(raw: unknown): NetFetchAttempt {
    return this.get(GetNetFetchAttemptInputSchema.parse(raw).id);
  }
  prepare(raw: unknown): NetFetchAdmission {
    const input = PrepareNetFetchInputSchema.parse(raw);
    const request = {
      url: input.url,
      maxBytes: input.maxBytes ?? NET_LIMITS.bytes,
      timeoutMs: input.timeoutMs ?? NET_LIMITS.timeoutMs,
    };
    const id = netFetchIdentity(input.operationId),
      inputHash = hash({ taskId: input.taskId, request });
    return this.write(() => {
      const task = this.authorized(input.taskId),
        grant = readNetGrant(this.store, task.id)!;
      assertFetchTarget(request.url, grant.domains);
      const previous = this.store.getRecord(KIND, id);
      if (previous) {
        const attempt = NetFetchAttemptSchema.parse(previous);
        if (attempt.inputHash !== inputHash)
          throw new HoraeError('NET_INPUT_CONFLICT', 'Network identity has different input');
        if (attempt.result) this.artifacts.read(attempt.result.artifactHash);
        return { attempt, record: attempt.state === 'SUCCEEDED' ? attempt.result : null };
      }
      const legacy = this.store.getRecord('net-fetch', id);
      if (legacy) {
        const record = NetFetchRecordSchema.parse(legacy);
        if (
          record.taskId !== task.id ||
          record.url !== input.url ||
          record.bytes > request.maxBytes
        )
          throw new HoraeError(
            'NET_INPUT_CONFLICT',
            'Stored network receipt differs from this request',
          );
        this.artifacts.read(record.artifactHash);
        return { attempt: null, record };
      }
      const at = new Date().toISOString();
      const attempt = this.put({
        version: 1,
        id,
        taskId: task.id,
        inputHash,
        request,
        domains: grant.domains,
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion,
        authorizationVersion: task.authorizationVersion,
        ownerEpoch: task.ownerEpoch,
        state: 'PREPARED',
        dispatchToken: null,
        processOwnerEpoch: null,
        settlementHash: null,
        reason: null,
        result: null,
        createdAt: at,
        updatedAt: at,
      });
      return { attempt, record: null };
    });
  }
  release(raw: unknown): NetFetchRelease {
    const input = ReleaseNetFetchInputSchema.parse(raw);
    return this.write(() => {
      const attempt = this.get(input.id);
      if (attempt.state !== 'PREPARED') return { released: false, attempt };
      if (!this.current(attempt))
        return {
          released: false,
          attempt: this.put({ ...attempt, state: 'STALE', reason: 'NET_SCOPE_CHANGED' }),
        };
      return {
        released: true,
        attempt: this.put({
          ...attempt,
          state: 'RELEASED',
          dispatchToken: input.token,
          processOwnerEpoch: this.owner.epoch,
        }),
      };
    });
  }
  settle(raw: unknown): NetFetchAttempt {
    const input = SettleNetFetchInputSchema.parse(raw),
      settlementHash = hash(input.outcome);
    return this.write(() => {
      const attempt = this.get(input.id);
      if (attempt.dispatchToken !== input.token || attempt.processOwnerEpoch !== this.owner.epoch)
        throw new HoraeError('NET_STALE_EXECUTOR', 'Network result belongs to another executor');
      if (attempt.settlementHash) {
        if (attempt.settlementHash !== settlementHash)
          throw new HoraeError(
            'NET_RESULT_CONFLICT',
            'Network identity already has another outcome',
          );
        return attempt;
      }
      if (attempt.state !== 'RELEASED')
        throw new HoraeError('NET_RESULT_NOT_PENDING', 'Network attempt is not released');
      if (input.outcome.kind === 'UNKNOWN')
        return this.put({
          ...attempt,
          state: 'UNKNOWN',
          reason: input.outcome.reason,
          settlementHash,
        });
      const result = input.outcome.result;
      const bytes = this.artifacts.read(result.artifactHash);
      if (
        bytes.length !== result.bytes ||
        bytes.length > (attempt.request.maxBytes ?? NET_LIMITS.bytes)
      )
        throw new HoraeError(
          'NET_RESULT_INVALID',
          'Network artifact differs from the admitted result',
        );
      assertFetchTarget(result.finalUrl, attempt.domains);
      const record = NetFetchRecordSchema.parse({
        ...result,
        id: attempt.id,
        taskId: attempt.taskId,
        url: attempt.request.url,
        createdAt: new Date().toISOString(),
      });
      const current = this.current(attempt);
      if (current) putNetFetch(this.store, record);
      return this.put({
        ...attempt,
        state: current ? 'SUCCEEDED' : 'STALE',
        reason: current ? null : 'NET_SCOPE_CHANGED',
        result: record,
        settlementHash,
      });
    });
  }
  recover(): void {
    this.write(() => {
      for (const raw of this.store.listRecords<unknown>(KIND)) {
        const attempt = NetFetchAttemptSchema.parse(raw);
        if (attempt.state === 'RELEASED' && attempt.processOwnerEpoch !== this.owner.epoch)
          this.put({ ...attempt, state: 'UNKNOWN', reason: 'PROCESS_RESTART' });
      }
    });
  }
  releasedIds(): string[] {
    const ids: string[] = [];
    for (const attempt of attempts(this.store))
      if (attempt.state === 'RELEASED') ids.push(attempt.id);
    return ids;
  }
}
