import { findTaskRun } from './task-run-record.js';
import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task, type Operation } from '../../contracts/src/index.js';
import {
  APPROVAL_REQUIRED_REASON,
  APPROVAL_WAITING_REASON,
  APPROVAL_WAIT_TIMEOUT_MS,
  ApprovalDescriptorSchema,
  ApprovalPolicySchema,
  ApprovalRequestSchema,
  ConfigureUserApprovalInputSchema,
  DecideUserApprovalInputSchema,
  GetUserApprovalsInputSchema,
  type ApprovalDescriptor,
  type ApprovalPolicy,
  type ApprovalRequest,
  type ApprovalGuardResult,
  type ApprovalDecisionResult,
  type UserApprovalView,
} from '../../contracts/src/approval.js';
import {
  WorkProposalSchema,
  type UserRunRecord,
  type UserTaskState,
  type UserTurnRecord,
} from '../../contracts/src/user-task.js';
import type { ClusterPlan, ClusterScope, ClusterTurn } from '../../contracts/src/cluster.js';
import { ArtifactStore, type Store } from '../../storage/src/index.js';

const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
export const approvalRequestId = (taskId: string, actionId: string) =>
  'approval-' + digest({ taskId, actionId });
export const approvalDenialCode = (request: ApprovalRequest | null) =>
  request?.reason === 'APPROVAL_TIMEOUT' ? 'APPROVAL_TIMEOUT' : 'APPROVAL_DENIED';
const now = () => new Date().toISOString();
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
export interface ApprovalHost {
  task(id: string): Task;
}
/** A user approval narrows existing grants. It is never a tool grant, budget or success receipt. */
export class ApprovalAuthority {
  constructor(
    private store: Store,
    private host: ApprovalHost,
  ) {}
  getPolicy(taskId: string): ApprovalPolicy {
    this.host.task(taskId);
    const raw = this.store.getRecord<ApprovalPolicy>('approval-policy', taskId);
    return raw
      ? ApprovalPolicySchema.parse(raw)
      : { taskId, mode: 'AUTO', revision: 0, source: 'legacy-grants', updatedAt: null };
  }
  ensure(taskId: string, mode: 'ASK' | 'AUTO'): ApprovalPolicy {
    const policy = this.getPolicy(taskId);
    if (policy.source !== 'legacy-grants') return policy;
    const next = ApprovalPolicySchema.parse({
      taskId,
      mode,
      revision: 1,
      source: 'explicit-user',
      updatedAt: now(),
    });
    this.store.putRecord('approval-policy', taskId, next);
    return next;
  }
  configure(raw: unknown): ApprovalPolicy {
    const input = ConfigureUserApprovalInputSchema.parse(raw),
      task = this.host.task(input.taskId),
      policy = this.getPolicy(task.id);
    if (task.revision !== input.expectedRevision)
      fail('VERSION_CONFLICT', 'Task changed before approval policy update');
    if (policy.revision !== input.expectedPolicyRevision)
      fail('APPROVAL_POLICY_CHANGED', 'Approval policy changed');
    const next = ApprovalPolicySchema.parse({
      taskId: task.id,
      mode: input.mode,
      revision: policy.revision + 1,
      source: 'explicit-user',
      updatedAt: now(),
    });
    this.store.putRecord('approval-policy', task.id, next);
    this.invalidate(task.id, 'APPROVAL_POLICY_CHANGED');
    this.event(task.id, 'ApprovalPolicyConfigured', {
      mode: next.mode,
      policyRevision: next.revision,
    });
    return next;
  }
  private all(taskId: string): ApprovalRequest[] {
    return this.store
      .recordsForTask<ApprovalRequest>('approval-request', taskId)
      .map((record) => ApprovalRequestSchema.parse(record))
      .sort((a, b) => a.sequence - b.sequence);
  }
  private event(taskId: string, type: string, payload: unknown) {
    this.store.appendEvent({ taskId, type, payload });
  }
  private put(request: ApprovalRequest) {
    this.store.putRecord('approval-request', request.id, ApprovalRequestSchema.parse(request));
  }
  private stale(request: ApprovalRequest, reason: string): ApprovalRequest {
    if (request.status !== 'STALE') {
      request.status = 'STALE';
      request.reason = reason;
      this.put(request);
      this.event(request.taskId, 'ApprovalInvalidated', { approvalId: request.id, reason });
    }
    return request;
  }
  /**
   * Settle a pending request nobody answered in time.
   *
   * Checked lazily on read rather than by a timer: the kernel has no scheduler,
   * and a lazy expiry is deterministic and testable. The decision stays `null` on
   * purpose - no person denied this, the wait expired, and inventing a
   * `desktop-user` decision would misreport who made it.
   */
  private expire(request: ApprovalRequest): ApprovalRequest {
    if (request.status !== 'PENDING') return request;
    const createdAt = Date.parse(request.createdAt);
    if (!Number.isFinite(createdAt) || Date.now() - createdAt < APPROVAL_WAIT_TIMEOUT_MS)
      return request;
    request.status = 'DENIED';
    request.reason = 'APPROVAL_TIMEOUT';
    this.put(request);
    this.event(request.taskId, 'ApprovalTimedOut', {
      approvalId: request.id,
      waitedMs: Date.now() - createdAt,
    });
    return request;
  }
  invalidate(taskId: string, reason: string): void {
    for (const request of this.all(taskId))
      if (['PENDING', 'APPROVED'].includes(request.status)) this.stale(request, reason);
  }
  private run(taskId: string, runId: string): UserRunRecord | null {
    const run = findTaskRun(this.store, taskId, runId);
    return run ?? null;
  }
  private binding(
    task: Task,
    descriptor: ApprovalDescriptor,
    policy: ApprovalPolicy,
    runOwnerEpoch: number,
  ) {
    return {
      descriptor,
      argsHash: digest(descriptor.call),
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
      ownerEpoch: task.ownerEpoch,
      runOwnerEpoch,
      policyRevision: policy.revision,
    };
  }
  private current(request: ApprovalRequest): boolean {
    const task = this.host.task(request.taskId),
      policy = this.getPolicy(task.id),
      d = request.descriptor,
      run = this.run(task.id, d.runId),
      state = this.store.getRecord<UserTaskState>('user-state', task.id);
    if (
      ['CANCELLED', 'ACCEPTED'].includes(task.status) ||
      !task.allowedCapabilities.includes(d.call.name) ||
      policy.revision !== request.policyRevision ||
      task.inputVersion !== request.inputVersion ||
      task.contractVersion !== request.contractVersion ||
      task.authorizationVersion !== request.authorizationVersion ||
      task.ownerEpoch !== request.ownerEpoch ||
      state?.runId !== d.runId ||
      !run ||
      run.runtimeOwnerEpoch !== request.runOwnerEpoch ||
      run.inputVersion !== task.inputVersion ||
      run.contractVersion !== task.contractVersion
    )
      return false;
    if (!(
      run.state === 'ACTIVE' ||
      // A wait is still a live approval. The legacy reason stays accepted so a
      // record written before the rename is still resolvable.
      (run.state === 'PAUSED' &&
        (run.reason === APPROVAL_WAITING_REASON || run.reason === APPROVAL_REQUIRED_REASON)) ||
      (run.state === 'STOPPED' && run.reason === 'STEP_LIMIT')
    ))
      return false;
    const source = this.store.getRecord<Operation>('operation', d.sourceOperationId);
    if (
      !source ||
      source.taskId !== task.id ||
      source.status !== 'SUCCEEDED' ||
      source.actualCost === null ||
      source.inputVersion !== task.inputVersion ||
      source.contractVersion !== task.contractVersion ||
      source.authorizationVersion !== task.authorizationVersion ||
      source.ownerEpoch !== task.ownerEpoch
    )
      return false;
    const turn = this.store.getRecord<UserTurnRecord | ClusterTurn>(
      d.scopeId === 'root' ? 'user-turn' : 'cluster-turn',
      d.sourceTurnId,
    );
    if (
      !turn ||
      turn.taskId !== task.id ||
      turn.operationId !== source.id ||
      turn.inputVersion !== task.inputVersion ||
      turn.contractVersion !== task.contractVersion
    )
      return false;
    if (
      d.scopeId === 'root'
        ? (turn as UserTurnRecord).runId !== d.runId
        : (turn as ClusterTurn).scopeId !== d.scopeId ||
          (turn as ClusterTurn).scopeEpoch !== d.scopeEpoch ||
          (turn as ClusterTurn).planId !== d.planId
    )
      return false;
    if (d.scopeId === 'root' && d.call.name === 'browser.control') {
      // A browser window has no workspace revision. The zero hash in the
      // descriptor is a sentinel; only the bounded run and task identity fence it.
      if (d.planId !== null || d.planRevision !== null || d.scopeEpoch !== task.ownerEpoch)
        return false;
    } else if (d.scopeId === 'root') {
      const workspace = this.store.getRecord<{
        state: string;
        revisionHash: string;
        authorizationVersion: number;
      }>('user-workspace', task.id);
      if (
        d.planId !== null ||
        d.planRevision !== null ||
        d.scopeEpoch !== task.ownerEpoch ||
        !workspace ||
        workspace.state !== 'ACTIVE' ||
        workspace.authorizationVersion !== task.authorizationVersion ||
        workspace.revisionHash !== d.resourceRevisionHash
      )
        return false;
    } else {
      const pointer = this.store.getRecord<{ planId: string }>('cluster-current', task.id),
        plan = d.planId ? this.store.getRecord<ClusterPlan>('cluster-plan', d.planId) : null,
        scope = this.store.getRecord<ClusterScope>('cluster-scope', d.scopeId);
      if (
        !plan ||
        pointer?.planId !== plan.id ||
        plan.taskId !== task.id ||
        plan.revision !== d.planRevision ||
        plan.state !== 'ACTIVE' ||
        plan.inputVersion !== task.inputVersion ||
        plan.contractVersion !== task.contractVersion ||
        plan.authorizationVersion !== task.authorizationVersion ||
        plan.ownerEpoch !== task.ownerEpoch ||
        !scope ||
        scope.taskId !== task.id ||
        scope.planId !== plan.id ||
        scope.epoch !== d.scopeEpoch ||
        ['CANCELLED', 'CLOSED', 'PAUSED', 'CANDIDATE', 'FAILED', 'BLOCKED'].includes(scope.state) ||
        scope.workspaceRevisionHash !== d.resourceRevisionHash ||
        !scope.allowedTools.includes(d.call.name as (typeof scope.allowedTools)[number])
      )
        return false;
    }
    return true;
  }
  private validateSource(task: Task, d: ApprovalDescriptor): void {
    const operation = this.store.getRecord<Operation>('operation', d.sourceOperationId);
    if (!operation?.artifactHash)
      fail('APPROVAL_SOURCE_INVALID', 'Effect has no settled source proposal');
    try {
      const proposal = WorkProposalSchema.parse(
        JSON.parse(
          new ArtifactStore(this.store.dataDir, { readOnly: true })
            .read(operation.artifactHash)
            .toString('utf8'),
        ),
      );
      if (
        proposal.kind !== 'tool' ||
        ![proposal.tool, ...(proposal.toolBatch ?? [])].some((call) => {
          if (canonicalJson(call) === canonicalJson(d.call)) return true;
          const applied = this.store.getRecord<{
            taskId: string;
            originalCall: unknown;
            compiledCall: unknown;
          }>('procedure-application', d.actionId);
          return (
            applied?.taskId === task.id &&
            canonicalJson(call) === canonicalJson(applied.originalCall) &&
            canonicalJson(d.call) === canonicalJson(applied.compiledCall)
          );
        })
      )
        fail(
          'APPROVAL_SOURCE_INVALID',
          'Approval arguments differ from the immutable source proposal',
        );
    } catch (error) {
      if (error instanceof HoraeError) throw error;
      fail('APPROVAL_SOURCE_INVALID', 'Effect source is missing or invalid');
    }
  }
  reviewSubject(taskId: string, approvalId: string): ApprovalRequest | null {
    const stored = this.store.getRecord<ApprovalRequest>('approval-request', approvalId);
    if (!stored || stored.taskId !== taskId) return null;
    const request = ApprovalRequestSchema.parse(stored);
    if (this.expire(request).status !== 'PENDING' || !this.current(request)) return null;
    try {
      this.validateSource(this.host.task(taskId), request.descriptor);
      return request;
    } catch {
      return null;
    }
  }
  /**
   * Evaluate one effect.
   *
   * `options.pending` makes the request wait for a person even when the legacy
   * `approval-policy` record says `AUTO`. The permission resolver, not that
   * legacy record, now decides *whether* to ask; this authority only decides how
   * the question is recorded and answered. Without the flag the two systems
   * disagree: a task on `workspace-write · ask` would still be waved through by a
   * leftover `AUTO` policy and never ask at all.
   */
  guard(
    task: Task,
    raw: ApprovalDescriptor,
    options: { pending?: boolean } = {},
  ): ApprovalGuardResult {
    const descriptor = ApprovalDescriptorSchema.parse(raw),
      policy = this.getPolicy(task.id),
      run = this.run(task.id, descriptor.runId),
      id = approvalRequestId(task.id, descriptor.actionId);
    const mustAsk = options.pending === true || policy.mode === 'ASK';
    if (!run) fail('APPROVAL_SOURCE_INVALID', 'Effect has no existing bounded run');
    const binding = this.binding(task, descriptor, policy, run.runtimeOwnerEpoch),
      bindingHash = digest(binding),
      existingRaw = this.store.getRecord<ApprovalRequest>('approval-request', id);
    let existing = existingRaw ? ApprovalRequestSchema.parse(existingRaw) : null;
    if (existing) {
      if (existing.bindingHash !== bindingHash || !this.current(existing))
        return {
          status: 'STALE',
          request: this.stale(existing, 'APPROVAL_BINDING_CHANGED'),
          policyRevision: policy.revision,
        };
      try {
        this.validateSource(task, descriptor);
      } catch {
        return {
          status: 'STALE',
          request: this.stale(existing, 'APPROVAL_SOURCE_INVALID'),
          policyRevision: policy.revision,
        };
      }
      if (existing.status === 'APPROVED')
        return { status: 'ALLOW', request: existing, policyRevision: policy.revision };
      if (existing.status === 'RELEASED')
        return { status: 'RELEASED', request: existing, policyRevision: policy.revision };
      const settled = this.expire(existing);
      return {
        status:
          settled.status === 'PENDING'
            ? 'PENDING'
            : settled.status === 'DENIED'
              ? 'DENIED'
              : 'STALE',
        request: settled,
        policyRevision: policy.revision,
      };
    }
    this.validateSource(task, descriptor);
    const record: ApprovalRequest = {
      id,
      taskId: task.id,
      sequence: (this.all(task.id).at(-1)?.sequence ?? 0) + 1,
      status: mustAsk ? 'PENDING' : 'APPROVED',
      descriptor,
      argsHash: binding.argsHash,
      bindingHash,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
      ownerEpoch: task.ownerEpoch,
      runOwnerEpoch: run.runtimeOwnerEpoch,
      policyRevision: policy.revision,
      policyMode: policy.mode,
      createdAt: now(),
      reason: null,
      decision: null,
      releasedAt: null,
    };
    if (!this.current(record))
      return {
        status: 'STALE',
        request: this.stale(record, 'APPROVAL_BINDING_CHANGED'),
        policyRevision: policy.revision,
      };
    if (!mustAsk) return { status: 'ALLOW', request: null, policyRevision: policy.revision };
    if (record.sequence > 2000) fail('APPROVAL_LIMIT', 'Approval request history limit reached');
    this.put(record);
    this.event(task.id, 'ApprovalRequested', {
      approvalId: id,
      actionId: descriptor.actionId,
      tool: descriptor.call.name,
      scopeId: descriptor.scopeId,
      argsHash: record.argsHash,
    });
    return { status: 'PENDING', request: record, policyRevision: policy.revision };
  }
  markReleased(task: Task, raw: ApprovalDescriptor): ApprovalRequest {
    const descriptor = ApprovalDescriptorSchema.parse(raw);
    const verdict = this.guard(task, descriptor),
      policy = this.getPolicy(task.id);
    if (verdict.status !== 'ALLOW')
      fail(
        verdict.status === 'RELEASED' ? 'APPROVAL_ALREADY_RELEASED' : 'APPROVAL_REQUIRED',
        'This exact effect is not newly approved for release',
      );
    const run = this.run(task.id, descriptor.runId)!,
      binding = this.binding(task, descriptor, policy, run.runtimeOwnerEpoch);
    const request = verdict.request ?? {
      id: approvalRequestId(task.id, descriptor.actionId),
      taskId: task.id,
      sequence: (this.all(task.id).at(-1)?.sequence ?? 0) + 1,
      status: 'APPROVED' as const,
      descriptor,
      argsHash: binding.argsHash,
      bindingHash: digest(binding),
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
      ownerEpoch: task.ownerEpoch,
      runOwnerEpoch: run.runtimeOwnerEpoch,
      policyRevision: policy.revision,
      policyMode: policy.mode,
      createdAt: now(),
      reason: null,
      decision: null,
      releasedAt: null,
    };
    request.status = 'RELEASED';
    request.releasedAt = now();
    this.put(request);
    this.event(task.id, 'ApprovalEffectReleased', {
      approvalId: request.id,
      actionId: descriptor.actionId,
      policyRevision: policy.revision,
      mode: policy.mode,
    });
    return request;
  }
  revalidateReleased(taskId: string, actionId: string): boolean {
    const raw = this.store.getRecord<ApprovalRequest>(
      'approval-request',
      approvalRequestId(taskId, actionId),
    );
    if (!raw) return this.getPolicy(taskId).source === 'legacy-grants';
    const request = ApprovalRequestSchema.parse(raw);
    if (request.status !== 'RELEASED') return false;
    if (!this.current(request)) {
      this.stale(request, 'APPROVAL_BINDING_CHANGED');
      return false;
    }
    try {
      this.validateSource(this.host.task(taskId), request.descriptor);
    } catch {
      this.stale(request, 'APPROVAL_SOURCE_INVALID');
      return false;
    }
    return true;
  }
  decide(raw: unknown, reviewId?: string): ApprovalDecisionResult {
    const input = DecideUserApprovalInputSchema.parse(raw),
      policy = this.getPolicy(input.taskId),
      stored = this.store.getRecord<ApprovalRequest>('approval-request', input.approvalId);
    if (!stored || stored.taskId !== input.taskId)
      fail('APPROVAL_NOT_FOUND', 'No approval request exists in this task');
    const request = ApprovalRequestSchema.parse(stored),
      fingerprint = digest(reviewId ? { input, reviewId } : input);
    if (request.decision && request.decision.fingerprint !== fingerprint)
      fail('APPROVAL_DECISION_CONFLICT', 'An approval decision is immutable');
    // A denial remains a terminal receipt even if its scope is now blocked or
    // a later turn changed the workspace. A replay must not rewrite it as stale.
    if (request.decision && (request.status === 'RELEASED' || request.status === 'DENIED'))
      return { policy, request, resume: null };
    if (!reviewId && this.expire(request).reason === 'APPROVAL_TIMEOUT')
      return { policy, request, resume: null };
    let sourceValid = true;
    try {
      this.validateSource(this.host.task(input.taskId), request.descriptor);
    } catch {
      sourceValid = false;
    }
    if (input.expectedPolicyRevision !== policy.revision || !this.current(request) || !sourceValid)
      this.stale(request, 'APPROVAL_BINDING_CHANGED');
    if (request.status === 'STALE') return { policy, request, resume: null };
    if (request.status === 'PENDING') {
      if (reviewId && (input.decision !== 'APPROVE' || this.expire(request).status !== 'PENDING'))
        fail('APPROVAL_REVIEW_STALE', 'Independent reviewer cannot decide this approval');
      request.decision = {
        ...(reviewId
          ? ({ decision: 'APPROVE', source: 'model-reviewer', reviewId } as const)
          : ({ decision: input.decision, source: 'desktop-user' } as const)),
        reason: input.reason,
        at: now(),
        fingerprint,
      };
      request.status = input.decision === 'APPROVE' ? 'APPROVED' : 'DENIED';
      request.reason = input.decision === 'DENY' ? 'USER_DENIED' : null;
      this.put(request);
      this.event(input.taskId, 'ApprovalDecided', {
        approvalId: request.id,
        decision: input.decision,
        ...(reviewId && { reviewId }),
      });
    } else if (!request.decision)
      fail('APPROVAL_DECISION_CONFLICT', 'Only a pending explicit request may be decided');
    return {
      policy,
      request,
      resume:
        request.status === 'APPROVED'
          ? {
              runId: request.descriptor.runId,
              scopeId: request.descriptor.scopeId,
              scopeEpoch: request.descriptor.scopeEpoch,
              planId: request.descriptor.planId,
            }
          : null,
    };
  }
  list(raw: unknown, onTimeout?: (request: ApprovalRequest) => void): UserApprovalView {
    const input = GetUserApprovalsInputSchema.parse(raw),
      policy = this.getPolicy(input.taskId),
      all = this.all(input.taskId).map((request) => {
        // A preview can discover the expiry before this poll. Reconcile the
        // matching wait even if the expired entry is outside this history page.
        const settled = this.expire(request);
        if (
          onTimeout &&
          settled.status === 'DENIED' &&
          settled.reason === 'APPROVAL_TIMEOUT' &&
          this.current(settled)
        )
          onTimeout(settled);
        if (settled.status !== 'PENDING') return settled;
        return this.current(settled)
          ? settled
          : { ...settled, status: 'STALE' as const, reason: 'APPROVAL_BINDING_CHANGED' };
      }),
      remaining = all.filter((request) => request.sequence > input.afterSequence),
      requests: ApprovalRequest[] = [];
    let bytes = 0;
    for (const request of remaining.slice(0, input.limit)) {
      const size = Buffer.byteLength(canonicalJson(request));
      if (requests.length && bytes + size > 256 * 1024) break;
      requests.push(request);
      bytes += size;
    }
    const hasMore = remaining.length > requests.length;
    return {
      policy,
      requests,
      total: all.length,
      pendingCount: all.filter((request) => request.status === 'PENDING').length,
      hasMore,
      nextAfterSequence: hasMore ? requests.at(-1)!.sequence : null,
      fullAccess: { available: false, reason: 'HOST_BACKEND_UNAVAILABLE' },
    };
  }
}
