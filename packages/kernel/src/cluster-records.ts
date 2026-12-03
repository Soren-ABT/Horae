import { WorkPlanAuthority, activeDelegationPolicy } from './work-plan.js';
import { randomUUID } from 'node:crypto';
import {
  canonicalJson,
  type Task,
  type Operation,
  type ModelExecutionRecord,
} from '../../contracts/src/index.js';
import {
  type ClusterPlan,
  type ClusterScope,
  type ClusterMessage,
  type ClusterTurn,
} from '../../contracts/src/cluster.js';
import { estimateReservation } from '../../providers/src/billing.js';
import { type Store, type ArtifactStore } from '../../storage/src/index.js';
import { RuntimeAuthority } from './runtime-state.js';
import type { ClusterHost } from './cluster-types.js';
import { fail, terminal } from './cluster-invariants.js';
export interface ClusterRecordPolicy {
  binding: RuntimeAuthority['binding'];
  workPlanEnabled: WorkPlanAuthority['enabled'];
  workPlan: WorkPlanAuthority['current'];
  delegationPolicy(taskId: string): ReturnType<typeof activeDelegationPolicy>;
}
export class ClusterRecords {
  constructor(
    private store: Pick<Store, 'getRecord' | 'putRecord' | 'recordsForTask'>,
    private artifacts: Pick<ArtifactStore, 'read' | 'put'>,
    private host: Pick<
      ClusterHost,
      'view' | 'reasoningAdmission' | 'task' | 'reasoningReservation'
    >,
    private policy: ClusterRecordPolicy,
  ) {}
  plan(taskId: string): ClusterPlan | null {
    const pointer = this.store.getRecord<{ planId: string }>('cluster-current', taskId);
    const p = pointer ? this.store.getRecord<ClusterPlan>('cluster-plan', pointer.planId) : null;
    if (p && p.taskId !== taskId) fail('CLUSTER_SCOPE_MISMATCH', 'Cluster belongs to another task');
    return p ?? null;
  }
  scopes(p: ClusterPlan): ClusterScope[] {
    return this.store
      .recordsForTask<ClusterScope>('cluster-scope', p.taskId)
      .filter((s) => s.planId === p.id);
  }
  turns(p: ClusterPlan): ClusterTurn[] {
    return this.store
      .recordsForTask<ClusterTurn>('cluster-turn', p.taskId)
      .filter((t) => t.planId === p.id);
  }
  turn(operationId: string): ClusterTurn | null {
    return this.store.getRecord<ClusterTurn>('cluster-operation', operationId) ?? null;
  }
  putTurn(t: ClusterTurn) {
    this.store.putRecord('cluster-turn', t.id, t);
    this.store.putRecord('cluster-operation', t.operationId, t);
  }
  put(p: ClusterPlan, s?: ClusterScope) {
    this.store.putRecord('cluster-plan', p.id, p);
    if (s) {
      if (this.policy.binding(p.taskId))
        s.localPhase =
          s.state === 'CANCELLED'
            ? 'CANCELLED'
            : s.state === 'CLOSED'
              ? 'COMPLETED'
              : s.state === 'CANDIDATE'
                ? 'REVIEW_WAIT'
                : s.state === 'PAUSED'
                  ? 'PAUSED'
                  : s.state === 'RUNNING'
                    ? 'MODEL_WAIT'
                    : s.pendingJobId || s.pendingToolRequestId
                      ? 'TOOL_WAIT'
                      : s.reasoningWait
                        ? 'VERIFY_WAIT'
                        : s.state === 'READY'
                          ? 'READY'
                          : 'BLOCKED';
      this.store.putRecord('cluster-scope', s.id, s);
    }
  }
  scope(p: ClusterPlan, id: string) {
    const s = this.store.getRecord<ClusterScope>('cluster-scope', id);
    if (!s || s.planId !== p.id || s.taskId !== p.taskId)
      fail('CLUSTER_SCOPE_NOT_FOUND', 'No matching scope');
    return s;
  }
  op(id: string) {
    return (
      this.store.getRecord<Operation>('operation', id) ??
      fail('NOT_FOUND', 'Cluster operation missing')
    );
  }
  current(p: ClusterPlan, t: Task) {
    return (
      p.inputVersion === t.inputVersion &&
      p.contractVersion === t.contractVersion &&
      p.authorizationVersion === t.authorizationVersion &&
      p.ownerEpoch === t.ownerEpoch &&
      !['CANCELLED', 'ACCEPTED'].includes(t.status)
    );
  }
  record(p: ClusterPlan, type: string, from: string, to: string, payload: unknown, epoch: number) {
    const sequence = p.nextSequence++,
      hash = this.artifacts.put(
        typeof payload === 'string' ? payload : canonicalJson(payload),
      ).hash;
    const m: ClusterMessage = {
      id: randomUUID(),
      taskId: p.taskId,
      planId: p.id,
      sequence,
      from,
      to,
      type,
      artifactHash: hash,
      scopeEpoch: epoch,
      inputVersion: p.inputVersion,
      contractVersion: p.contractVersion,
      authorizationVersion: p.authorizationVersion,
      status: 'RECEIVED',
    };
    this.store.putRecord('cluster-message', m.id, m);
    this.store.putRecord('cluster-outbox', m.id, { ...m, status: 'PENDING' });
    this.put(p);
    return m;
  }
  messages(p: ClusterPlan) {
    return this.store
      .recordsForTask<ClusterMessage>('cluster-message', p.taskId)
      .filter((m) => m.planId === p.id)
      .sort((a, b) => a.sequence - b.sequence);
  }
  page(hash: string, offset: number, max: number) {
    const bytes = this.artifacts.read(hash);
    if (offset > bytes.length || (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80))
      fail('CLUSTER_INVALID_CURSOR', 'Use an exact UTF-8 continuation offset');
    let end = Math.min(bytes.length, offset + max);
    while (end < bytes.length && end > offset && (bytes[end]! & 0xc0) === 0x80) end--;
    return {
      artifactHash: hash,
      offsetBytes: offset,
      totalBytes: bytes.length,
      text: bytes.subarray(offset, end).toString('utf8'),
      nextOffsetBytes: end < bytes.length ? end : null,
      truncated: end < bytes.length,
    };
  }
  calls(taskId: string) {
    return this.host
      .view(taskId)
      .operations.filter(
        (o) =>
          ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status) &&
          o.capability === 'model.generate',
      );
  }
  counts(taskId: string) {
    const calls = this.calls(taskId),
      providerActive = { openai: 0, anthropic: 0, google: 0 };
    for (const o of calls) {
      const e = this.store.getRecord<ModelExecutionRecord>('model-execution', o.id);
      if (e) providerActive[e.binding.provider]++;
    }
    return { activeCalls: calls.length, providerActive };
  }
  contextOperations(taskId: string, scopeId: string) {
    return this.host.view(taskId).operations.filter((o) => {
      const e = this.store.getRecord<ModelExecutionRecord>('model-execution', o.id);
      return e?.contextJobId && e.consumer?.scopeId === scopeId;
    });
  }
  readyWait(p: ClusterPlan, w: NonNullable<ClusterScope['waiting']>, id: string) {
    const done = w.scopeIds.map((s) => terminal(this.scope(p, s))),
      boundary = Math.max(
        w.afterSequence,
        id === 'root' ? p.rootInboxCursor : this.scope(p, id).inboxCursor,
      );
    return (
      (w.mode === 'all' ? done.every(Boolean) : done.some(Boolean)) ||
      this.messages(p).some(
        (m) =>
          m.to === id &&
          m.status === 'RECEIVED' &&
          m.sequence > boundary &&
          (this.policy.workPlanEnabled(p.taskId)
            ? [
                'EVIDENCE',
                'DEPENDENCY_READY',
                'CONFLICT',
                'CORRECTION',
                'CONTROL',
                'NEEDS_INPUT',
                'BLOCKED',
                'FAILED',
              ]
            : ['FOLLOW_UP', 'CORRECTION', 'CONTROL', 'NEEDS_INPUT', 'BLOCKED', 'FAILED']
          ).includes(m.type),
      )
    );
  }
  rootReady(taskId: string, actualProvider?: 'openai' | 'anthropic' | 'google') {
    const p = this.plan(taskId);
    if (!p || p.state === 'DISABLED') return true;
    const local = this.host.reasoningAdmission?.(taskId);
    if (local && !local.ready) return false;
    const provider = actualProvider ?? local?.provider ?? p.primary.modelBinding.provider;
    const counts = this.counts(taskId);
    return (
      p.state === 'ACTIVE' &&
      this.current(p, this.host.task(taskId)) &&
      counts.activeCalls < p.maxActive &&
      counts.providerActive[provider] < p.providerConcurrency[provider] &&
      (!!local || !p.rootWaiting || this.readyWait(p, p.rootWaiting, 'root'))
    );
  }
  unresolved(taskId: string) {
    const p = this.plan(taskId);
    return p
      ? this.scopes(p).filter(
          (s) => !['CANCELLED', 'CLOSED'].includes(s.state) && (!terminal(s) || !s.resolution),
        )
      : [];
  }
  rootTail(p: ClusterPlan): {
    minimumRootCalls: number;
    protectedVerificationMicroUsd: number;
    protectedRootMicroUsd: number;
    protectedReasoningMicroUsd: number;
  } {
    const unresolved = this.scopes(p).filter(
      (s) => !['CANCELLED', 'CLOSED'].includes(s.state) && (!terminal(s) || !s.resolution),
    ).length;
    const minimumRootCalls = Math.max(p.protectedRootTurns, unresolved + 1);
    const protectedReasoningMicroUsd = this.host.reasoningReservation?.(p.taskId) ?? 0;
    const policy = this.policy.delegationPolicy(p.taskId);
    const workPlan = this.policy.workPlan(p.taskId);
    const verificationSlots =
      policy && workPlan?.composition.length ? policy.closingWorkerCalls : 0;
    const verificationReserve = verificationSlots
      ? Math.min(...p.roles.map((r) => estimateReservation(r.slot.priceProfile).reserveMicroUsd)) *
        verificationSlots
      : 0;
    const alreadyReserved = this.scopes(p)
      .filter((s) => s.packet.compositionCheckIds?.length)
      .reduce(
        (sum, s) =>
          sum +
          this.turns(p)
            .filter((t) => t.scopeId === s.id)
            .reduce((n, t) => {
              const op = this.op(t.operationId);
              return (
                n + (['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(op.status) ? op.reserve : 0)
              );
            }, 0),
        0,
      );
    const protectedVerificationMicroUsd = Math.max(0, verificationReserve - alreadyReserved);
    return {
      protectedReasoningMicroUsd,
      protectedVerificationMicroUsd,
      minimumRootCalls,
      protectedRootMicroUsd:
        estimateReservation(p.primary.priceProfile).reserveMicroUsd * minimumRootCalls +
        protectedReasoningMicroUsd +
        protectedVerificationMicroUsd,
    };
  }
}
