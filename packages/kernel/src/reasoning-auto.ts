import { canonicalJson, HoraeError, type Task, type Operation } from '../../contracts/src/index.js';
import {
  ConfigureUserReasoningPolicyInputSchema,
  GetUserReasoningPolicyInputSchema,
  GetUserReasoningTriggersInputSchema,
  type ReasoningPolicy,
  type UserReasoningPolicyView,
  type UserReasoningTriggersPage,
  type ReasoningAutoTrigger,
  type ReasoningAutoAdvisory,
  type ReasoningAdvisoryFrame,
  type ReasoningWorkUnit,
} from '../../contracts/src/reasoning-assist.js';
import {
  WorkProposalSchema,
  type WorkProposal,
  type UserTurnRecord,
  type UserRunRecord,
} from '../../contracts/src/user-task.js';
import { estimateReservation } from '../../providers/src/billing.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { reasoningOperations } from '../../storage/src/reasoning-turns.js';
import { refusedBatchKey, type RecordedCompletion } from './native-call-plan.js';
import { userTurnForYield, yieldUnreleasedUserTurn } from './user-turn-yield.js';
import type { ReasoningHost } from './reasoning-state.js';
import {
  digest,
  requestAutoReasoning,
  rootProposalHash,
  type ReasoningAutoRequestHost,
} from './reasoning-auto-request.js';
export { rootProposalHash } from './reasoning-auto-request.js';
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
const limits = {
  maxEpisodesPerRun: 1,
  maxLocalCalls: 1,
  maxAdditionalModelCalls: 2,
  cooldownRootTurns: 3,
} as const;
interface AutoHost extends ReasoningHost, ReasoningAutoRequestHost {
  unit(taskId: string, id: string): ReasoningWorkUnit;
  fresh(unit: ReasoningWorkUnit, task: Task): boolean;
  cancel(unit: ReasoningWorkUnit): UserReasoningPolicyView['effect'];
}
/** Observable repeat detection and advice attribution; never a correctness oracle or a second wallet. */
export class ReasoningAutoAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: AutoHost,
  ) {}
  policy(taskId: string): ReasoningPolicy {
    this.host.root(taskId);
    return (
      this.store.getRecord<ReasoningPolicy>('reasoning-policy', taskId) ?? {
        taskId,
        revision: 0,
        mode: (this.host.defaultAuto?.(taskId) ?? this.host.ultra?.(taskId)) ? 'AUTO' : 'MANUAL',
        artifactHash: null,
        bindingHash: this.host.ultra?.(taskId) ? digest(this.host.root(taskId).modelBinding) : null,
        maxAutoMicroUsd: this.host.ultra?.(taskId) ? 2 : null,
        limits,
      }
    );
  }
  policyGet(raw: unknown): UserReasoningPolicyView {
    const i = GetUserReasoningPolicyInputSchema.parse(raw);
    return { policy: this.policy(i.taskId), view: this.host.view(i.taskId), effect: null };
  }
  allowsLegacyRequest(taskId: string) {
    const policy = this.policy(taskId);
    return policy.mode === 'AUTO' && !policy.dialogue;
  }
  configure(raw: unknown): UserReasoningPolicyView {
    const i = ConfigureUserReasoningPolicyInputSchema.parse(raw),
      t = this.host.task(i.taskId),
      old = this.policy(t.id);
    if (t.revision !== i.expectedRevision)
      fail('VERSION_CONFLICT', 'Policy configuration targets an obsolete task revision');
    if (['ACCEPTED', 'CANCELLED'].includes(t.status))
      fail('TASK_STOPPED', 'Closed-task policy changes cannot authorize work');
    const reserve = estimateReservation(this.host.root(t.id).priceProfile).reserveMicroUsd;
    const body = {
      taskId: t.id,
      revision: old.revision + 1,
      mode: i.mode,
      bindingHash: digest(this.host.root(t.id).modelBinding),
      maxAutoMicroUsd: i.maxAutoMicroUsd ?? old.maxAutoMicroUsd ?? 2 * reserve,
      ...(i.dialogue ? { dialogue: i.dialogue } : old.dialogue ? { dialogue: old.dialogue } : {}),
      limits,
      reason: i.reason,
    };
    const policy: ReasoningPolicy = {
      ...body,
      artifactHash: this.artifacts.put(canonicalJson(body)).hash,
    };
    this.store.putRecord('reasoning-policy', t.id, policy);
    const active = this.host.selected(t.id),
      pending = this.pending(t.id),
      target =
        active?.origin === 'AUTO'
          ? active
          : pending
            ? this.host.unit(t.id, pending.workUnitId)
            : null;
    let effect: UserReasoningPolicyView['effect'] = null;
    const disposed = (unit: ReasoningWorkUnit) =>
      !!unit.dialogue?.deliveredTurnId ||
      !!this.store.getRecord('reasoning-consumed', unit.workUnitId) ||
      (!!unit.autoTriggerId &&
        this.store.getRecord<ReasoningAutoAdvisory>('reasoning-auto-advisory', unit.autoTriggerId)
          ?.status === 'DISPOSITIONED');
    const onlyRoundLimit =
      old.mode === policy.mode &&
      old.mode === 'AUTO' &&
      !!old.dialogue &&
      !!policy.dialogue &&
      (old.dialogue.minDiscussionRounds !== policy.dialogue.minDiscussionRounds ||
        old.dialogue.maxDiscussionRounds !== policy.dialogue.maxDiscussionRounds) &&
      old.maxAutoMicroUsd === policy.maxAutoMicroUsd &&
      canonicalJson({ ...old.dialogue, minDiscussionRounds: null, maxDiscussionRounds: null }) ===
        canonicalJson({ ...policy.dialogue, minDiscussionRounds: null, maxDiscussionRounds: null });
    if (onlyRoundLimit) {
      for (const unit of this.store.recordsForTask<ReasoningWorkUnit>(
        'reasoning-work-unit',
        t.id,
      )) {
        if (
          unit.origin === 'AUTO' &&
          unit.dialogue?.directed &&
          !disposed(unit) &&
          unit.autoPolicyRevision === old.revision
        ) {
          unit.autoPolicyRevision = policy.revision;
          this.store.putRecord('reasoning-work-unit', unit.workUnitId, unit);
        }
      }
    }
    if (
      target?.origin === 'AUTO' &&
      !disposed(target) &&
      !(onlyRoundLimit && target.dialogue?.directed)
    ) {
      effect = this.host.cancel(target);
      if (pending) {
        const response = this.cancelResponse(pending);
        effect!.operationIds.push(...response);
        pending.status = 'CANCELLED';
        this.store.putRecord('reasoning-auto-advisory', pending.triggerId, pending);
        this.status(t.id, pending.triggerId, 'CANCELLED', 'POLICY_CHANGED');
      }
    }
    for (const unit of this.store
      .recordsForTask<ReasoningWorkUnit>('reasoning-work-unit', t.id)
      .filter(
        (u) =>
          u.origin === 'AUTO' &&
          u.workUnitId !== target?.workUnitId &&
          !(onlyRoundLimit && u.dialogue?.directed) &&
          !disposed(u) &&
          !['CANCELLED', 'STALE', 'FAILED'].includes(u.state),
      )) {
      const local = this.host.cancel(unit);
      this.cancelUnit(unit);
      if (local) {
        if (!effect) effect = local;
        else effect.operationIds.push(...local.operationIds);
      }
    }
    this.host.save(t, 'ReasoningPolicyConfigured', {
      policyRevision: policy.revision,
      mode: policy.mode,
      effect,
    });
    return { policy, view: this.host.view(t.id), effect };
  }
  private records(taskId: string) {
    return this.store
      .recordsForTask<ReasoningAutoAdvisory>('reasoning-auto-advisory', taskId)
      .sort((a, b) => a.createdSequence - b.createdSequence);
  }
  private fresh(a: ReasoningAutoAdvisory, t: Task) {
    if (a.taskId !== t.id) return false;
    const u = this.host.unit(t.id, a.workUnitId);
    return (
      this.host.fresh(u, t) &&
      u.epoch === a.workUnitEpoch &&
      a.inputVersion === t.inputVersion &&
      a.contractVersion === t.contractVersion &&
      a.authorizationVersion === t.authorizationVersion &&
      a.ownerEpoch === t.ownerEpoch &&
      u.state !== 'CANCELLED' &&
      u.state !== 'STALE'
    );
  }
  advisories(taskId: string) {
    const t = this.host.task(taskId);
    return this.records(taskId).map((a) => ({
      ...a,
      status: ['CANCELLED', 'FAILED', 'STALE'].includes(a.status)
        ? a.status
        : this.fresh(a, t)
          ? a.status
          : ('STALE' as const),
    }));
  }
  pending(taskId: string, scopeId = 'root') {
    return (
      this.advisories(taskId).find(
        (a) => a.status === 'PENDING' && (a.consumer?.scopeId ?? 'root') === scopeId,
      ) ?? null
    );
  }
  private status(
    taskId: string,
    id: string,
    status: ReasoningAutoTrigger['status'],
    reason: string,
  ) {
    const t = this.store.getRecord<ReasoningAutoTrigger>('reasoning-auto-trigger', id);
    if (t?.taskId === taskId && t.id === id) {
      t.status = status;
      t.reason = reason;
      this.store.putRecord('reasoning-auto-trigger', id, t);
    }
  }
  failed(unit: ReasoningWorkUnit, reason: string) {
    if (unit.autoTriggerId) this.status(unit.taskId, unit.autoTriggerId, 'FAILED', reason);
  }
  dialogueTransition(
    unit: ReasoningWorkUnit,
    status:
      | 'STARTED'
      | 'DIALOGUE_NEEDS_INPUT'
      | 'DIALOGUE_CONVERGED'
      | 'DIALOGUE_LIMITED'
      | 'DIALOGUE_DELIVERED'
      | 'FAILED'
      | 'CANCELLED',
    reason: string,
  ) {
    if (!unit.dialogue || !unit.autoTriggerId) return;
    const trigger = this.store.getRecord<ReasoningAutoTrigger>(
      'reasoning-auto-trigger',
      unit.autoTriggerId,
    );
    if (
      trigger?.taskId !== unit.taskId ||
      !['STARTED', 'DIALOGUE_NEEDS_INPUT', 'DIALOGUE_CONVERGED', 'DIALOGUE_LIMITED'].includes(
        trigger.status,
      )
    )
      return;
    if (
      status === 'DIALOGUE_DELIVERED' &&
      !['DIALOGUE_CONVERGED', 'DIALOGUE_LIMITED'].includes(trigger.status)
    )
      return;
    if (
      ['DIALOGUE_CONVERGED', 'DIALOGUE_LIMITED'].includes(trigger.status) &&
      !['DIALOGUE_DELIVERED', 'CANCELLED'].includes(status)
    )
      return;
    this.status(unit.taskId, trigger.id, status, reason);
  }
  triggers(raw: unknown): UserReasoningTriggersPage {
    const i = GetUserReasoningTriggersInputSchema.parse(raw);
    this.host.root(i.taskId);
    const all = this.store
      .recordsForTask<ReasoningAutoTrigger>('reasoning-auto-trigger', i.taskId)
      .sort((a, b) => a.createdSequence - b.createdSequence);
    return {
      triggers: all.slice(i.offset, i.offset + i.limit),
      total: all.length,
      nextOffset: i.offset + i.limit < all.length ? i.offset + i.limit : null,
    };
  }
  private sourceTurns(task: Task) {
    return this.store
      .recordsForTask<UserTurnRecord>('user-turn', task.id)
      .filter(
        (t) =>
          !t.reasoning &&
          !t.reasoningAdvisory &&
          t.inputVersion === task.inputVersion &&
          t.contractVersion === task.contractVersion,
      )
      .sort((a, b) => a.ordinal - b.ordinal);
  }
  private validRoot(turn: UserTurnRecord, task: Task) {
    const op = this.store.getRecord<Operation>('operation', turn.operationId),
      r = this.store.getRecord<{ billing: { status: string } }>('model-result', turn.operationId);
    return (
      turn.status === 'SETTLED' &&
      op?.status === 'SUCCEEDED' &&
      op.actualCost !== null &&
      op.authorizationVersion === task.authorizationVersion &&
      op.ownerEpoch === task.ownerEpoch &&
      !!r &&
      ['KNOWN', 'UNPRICED'].includes(r.billing.status)
    );
  }
  request(taskId: string, scopeId: string, scopeEpoch: number, turnId: string, raw: WorkProposal) {
    return requestAutoReasoning(
      {
        store: this.store,
        artifacts: this.artifacts,
        host: this.host,
        readPolicy: (taskId) => this.policy(taskId),
        pending: (taskId, scopeId) => this.pending(taskId, scopeId) !== null,
      },
      taskId,
      scopeId,
      scopeEpoch,
      turnId,
      raw,
    );
  }
  maybe(task: Task, run: UserRunRecord) {
    if (this.host.ultra?.(task.id)) return;
    const selected = this.host.selected(task.id);
    const policy = this.policy(task.id);
    if (
      policy.mode !== 'AUTO' ||
      !!policy.dialogue ||
      (selected && !['CANCELLED', 'FAILED', 'STALE'].includes(selected.state)) ||
      this.pending(task.id)
    )
      return;
    const turns = this.sourceTurns(task),
      pair = turns.slice(-2);
    if (
      pair.length !== 2 ||
      pair.some(
        (t) =>
          t.runId !== run.id ||
          t.proposalKind !== 'progress' ||
          !this.validRoot(t, task) ||
          !t.responseArtifactHash,
      )
    )
      return;
    const hashes = pair.map((t) => {
      const proposal = WorkProposalSchema.parse(
        JSON.parse(this.artifacts.read(t.responseArtifactHash!).toString('utf8')),
      );
      const native =
        t.capabilityManifestHash &&
        this.store.getRecord<{ nativeCompletionHash?: string }>('model-result', t.operationId)
          ?.nativeCompletionHash;
      const batch = native
        ? refusedBatchKey(
            JSON.parse(this.artifacts.read(native).toString('utf8')) as RecordedCompletion,
            t.operationId,
          )
        : undefined;
      return rootProposalHash(proposal, batch);
    });
    const norm = hashes[0]!;
    if (norm !== hashes[1]) return;
    const evidence = pair[0]!.evidenceFingerprint ?? 'MISSING';
    const evidenceKey = digest({
      taskId: task.id,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
      normalizedProposalHash: norm,
      evidenceFingerprint: evidence,
    });
    const rootTurnCount = this.store
      .recordsForTask<UserTurnRecord>('user-turn', task.id)
      .filter(
        (t) =>
          !t.reasoning &&
          t.status === 'SETTLED' &&
          this.store.getRecord<Operation>('operation', t.operationId)?.status === 'SUCCEEDED' &&
          ['KNOWN', 'UNPRICED'].includes(
            this.store.getRecord<{ billing: { status: string } }>('model-result', t.operationId)
              ?.billing.status ?? '',
          ),
      ).length;
    const id =
      'auto-trigger-' +
      digest({ evidenceKey, runId: run.id, policyRevision: policy.revision }).slice(0, 48);
    if (this.store.getRecord('reasoning-auto-trigger', id)) return;
    const root = this.host.root(task.id),
      reserve = estimateReservation(root.priceProfile).reserveMicroUsd;
    const plan = this.store.getRecord<{ planId: string }>('cluster-current', task.id),
      cluster = plan ? this.store.getRecord<{ state: string }>('cluster-plan', plan.planId) : null;
    const state = this.host.state(task.id),
      last = this.store
        .recordsForTask<ReasoningAutoTrigger>('reasoning-auto-trigger', task.id)
        .filter((t) => t.workUnitId !== null)
        .sort((a, b) => a.rootTurnCount - b.rootTurnCount)
        .at(-1);
    let reason: string | null = null;
    if (state.collaborationId || cluster?.state === 'ACTIVE') reason = 'SINGLE_ONLY';
    else if (state.repeatedProposals !== 2) reason = 'ROOT_BREAKER_NOT_ELIGIBLE';
    else if (policy.bindingHash !== digest(root.modelBinding)) reason = 'POLICY_BINDING_CHANGED';
    else if (evidence === 'MISSING' || pair[1]!.evidenceFingerprint !== evidence)
      reason = 'NEW_OR_UNTRACKED_TOOL_EVIDENCE';
    else if (this.store.getRecord('reasoning-auto-run', `${task.id}:${run.id}`))
      reason = 'RUN_AUTO_LIMIT';
    else if (this.store.getRecord('reasoning-auto-evidence', evidenceKey))
      reason = 'EVIDENCE_ALREADY_CONSUMED';
    else if (last && rootTurnCount - last.rootTurnCount < 3) reason = 'ROOT_TURN_COOLDOWN';
    else if (
      run.state !== 'ACTIVE' ||
      run.runtimeOwnerEpoch !== this.host.ownerEpoch ||
      run.maxSteps - run.stepsAllocated < 3
    )
      reason = 'EXISTING_RUN_ALLOWANCE_REQUIRED';
    else if (
      this.host.view(task.id).budget.available < 2 * reserve + this.host.tailBudget(task) ||
      (policy.maxAutoMicroUsd ?? 0) < 2 * reserve
    )
      reason = 'AUTO_BUDGET_PROTECTED';
    const workUnitId = reason
      ? null
      : 'auto-unit-' + digest({ taskId: task.id, runId: run.id, evidenceKey }).slice(0, 48);
    const body = {
      id,
      taskId: task.id,
      policyRevision: policy.revision,
      runId: run.id,
      evidenceKey,
      normalizedProposalHash: norm,
      sourceTurnIds: pair.map((t) => t.id),
      sourceArtifactHashes: pair.map((t) => t.responseArtifactHash!),
      evidenceFingerprint: evidence,
      rootTurnCount,
      status: reason ? ('SKIPPED' as const) : ('STARTED' as const),
      reason: reason ?? 'ROOT_PROGRESS_REPEAT',
      workUnitId,
    };
    const trigger: ReasoningAutoTrigger = {
      ...body,
      createdSequence: this.store.appendEvent({
        taskId: task.id,
        type: 'ReasoningAutoTriggerRecorded',
        payload: { triggerId: id, evidenceKey, status: body.status, reason: body.reason },
      }),
      artifactHash: this.artifacts.put(
        canonicalJson({ version: 1, kind: 'root-progress-repeat-evidence', ...body }),
      ).hash,
    };
    this.store.putRecord('reasoning-auto-trigger', id, trigger);
    if (reason) return;
    this.store.putRecord('reasoning-auto-run', `${task.id}:${run.id}`, {
      triggerId: id,
      evidenceKey,
    });
    this.store.putRecord('reasoning-auto-evidence', evidenceKey, {
      taskId: task.id,
      triggerId: id,
      runId: run.id,
    });
    this.host.launch(
      {
        taskId: task.id,
        workUnitId: workUnitId!,
        expectedRevision: task.revision,
        expectedRunId: run.id,
        expectedOwnerEpoch: task.ownerEpoch,
        question:
          'The last two settled root progress proposals repeated without new tool evidence. Diagnose one concrete possible gap or next discriminating step. Repetition is not evidence the answer is wrong. Return a bounded unverified advisory; preserve all root obligations.',
        target: { kind: 'ROOT' },
        maxCalls: 1,
        budgetMicroUsd: policy.maxAutoMicroUsd!,
      },
      policy,
      id,
    );
  }
  publish(
    unit: ReasoningWorkUnit,
    turn: UserTurnRecord,
    proposal: WorkProposal,
    candidateHash: string,
  ) {
    const t = this.host.task(unit.taskId),
      report = proposal.reasoningReport ?? {
        result: proposal.kind === 'needs_input' ? ('NEEDS_DATA' as const) : ('PARTIAL' as const),
        claims: [],
        assumptions: [],
        unresolved: proposal.frontier.unresolved,
      };
    const reportArtifactHash = this.artifacts.put(canonicalJson(report)).hash;
    const a: ReasoningAutoAdvisory = {
      ...(unit.consumer ? { consumer: unit.consumer } : {}),
      triggerId: unit.autoTriggerId!,
      taskId: t.id,
      workUnitId: unit.workUnitId,
      workUnitEpoch: unit.epoch,
      sourceRunId: unit.sourceRunId,
      candidateTurnId: turn.id,
      candidateArtifactHash: candidateHash,
      reportArtifactHash,
      inputVersion: t.inputVersion,
      contractVersion: t.contractVersion,
      authorizationVersion: t.authorizationVersion,
      ownerEpoch: t.ownerEpoch,
      policyRevision: unit.autoPolicyRevision!,
      budgetMicroUsd: unit.budgetMicroUsd,
      status: 'PENDING',
      assurance: 'UNVERIFIED_ADVISORY',
      checkCoverage: 'NONE',
      responseOperationId: null,
      disposition: null,
      createdSequence: this.store.lastTaskEventSequence(t.id) + 1,
    };
    this.store.putRecord('reasoning-auto-advisory', a.triggerId, a);
    this.status(a.taskId, a.triggerId, 'ADVISORY_RETURNED', 'UNVERIFIED_ADVISORY');
    return a;
  }
  marker(a: ReasoningAutoAdvisory): ReasoningAdvisoryFrame {
    return {
      ...(a.consumer ? { consumer: a.consumer } : {}),
      triggerId: a.triggerId,
      workUnitId: a.workUnitId,
      workUnitEpoch: a.workUnitEpoch,
      reportArtifactHash: a.reportArtifactHash,
    };
  }
  private usage(a: ReasoningAutoAdvisory) {
    return reasoningOperations(this.store, a.taskId, a.workUnitId, a.triggerId).reduce(
      (n, o) =>
        n +
        (o.actualCost ??
          (['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status) ? o.reserve : 0)),
      0,
    );
  }
  operations(unit: ReasoningWorkUnit) {
    if (!unit.autoTriggerId) return [];
    const a = this.store.getRecord<ReasoningAutoAdvisory>(
      'reasoning-auto-advisory',
      unit.autoTriggerId,
    );
    const response =
      a?.taskId === unit.taskId && a.workUnitId === unit.workUnitId && a.responseOperationId
        ? this.store.getRecord<Operation>('operation', a.responseOperationId)
        : undefined;
    return response?.taskId === unit.taskId ? [response] : [];
  }
  response(task: Task, run: UserRunRecord, scopeId = 'root') {
    const a = this.pending(task.id, scopeId);
    if (!a) return null;
    const scope = a.consumer ? this.host.consumer?.(task.id, scopeId) : null;
    const reserve = estimateReservation(
      scope?.slot.priceProfile ?? this.host.root(task.id).priceProfile,
    ).reserveMicroUsd;
    if (
      a.responseOperationId ||
      run.id !== a.sourceRunId ||
      run.state !== 'ACTIVE' ||
      run.maxSteps - run.stepsAllocated < 2 ||
      this.host.view(task.id).budget.available < reserve + this.host.tailBudget(task) ||
      this.usage(a) + reserve > a.budgetMicroUsd
    )
      return null;
    return a;
  }
  issued(a: ReasoningAutoAdvisory, turn: UserTurnRecord) {
    a.responseOperationId = turn.operationId;
    this.store.putRecord('reasoning-auto-advisory', a.triggerId, a);
  }
  validate(task: Task, turn: UserTurnRecord) {
    const m = turn.reasoningAdvisory,
      a = m
        ? this.store.getRecord<ReasoningAutoAdvisory>('reasoning-auto-advisory', m.triggerId)
        : null;
    if (
      !a ||
      a.status !== 'PENDING' ||
      !this.fresh(a, task) ||
      canonicalJson(this.marker(a)) !== canonicalJson(m) ||
      a.sourceRunId !== turn.runId ||
      (a.responseOperationId && a.responseOperationId !== turn.operationId)
    )
      fail(
        'REASONING_ADVISORY_STALE',
        'The issued root advice response no longer owns this advisory',
      );
    return a;
  }
  canObserve(task: Task, turn: UserTurnRecord) {
    try {
      this.validate(task, turn);
      return true;
    } catch {
      return false;
    }
  }
  disposition(
    task: Task,
    turn: UserTurnRecord,
    proposal: WorkProposal | null,
    releaseConsumer = true,
  ) {
    const a = this.validate(task, turn),
      d = proposal?.reasoningDisposition;
    if (
      !d ||
      d.workUnitId !== a.workUnitId ||
      d.workUnitEpoch !== a.workUnitEpoch ||
      d.reportArtifactHash !== a.reportArtifactHash ||
      (d.decision === 'NEEDS_INPUT' && proposal!.kind !== 'needs_input')
    )
      return false;
    this.verifyOne(a);
    const body = { ...d, sourceTurnId: turn.id, sourceOperationId: turn.operationId };
    a.disposition = { ...body, artifactHash: this.artifacts.put(canonicalJson(body)).hash };
    a.status = 'DISPOSITIONED';
    this.store.putRecord('reasoning-auto-advisory', a.triggerId, a);
    this.store.putRecord('reasoning-consumed', a.workUnitId, {
      taskId: task.id,
      assurance: 'ROOT_MODEL_DISPOSITION_NOT_PROOF',
    });
    this.status(task.id, a.triggerId, 'DISPOSITIONED', d.decision);
    if (a.consumer && releaseConsumer)
      this.host.consumerWait?.(task.id, a.consumer, null, a.workUnitId);
    return true;
  }
  rejectResponse(task: Task, turn: UserTurnRecord, reason: string) {
    const a = this.validate(task, turn);
    a.status = 'FAILED';
    this.store.putRecord('reasoning-auto-advisory', a.triggerId, a);
    this.status(task.id, a.triggerId, 'FAILED', reason);
    if (a.consumer) this.host.consumerWait?.(task.id, a.consumer, null, a.workUnitId);
  }
  context(task: Task, scopeId = 'root') {
    const a = this.pending(task.id, scopeId);
    if (!a) return null;
    this.verifyOne(a);
    return {
      taskId: a.taskId,
      ...(a.consumer ? { consumer: a.consumer } : {}),
      workUnitId: a.workUnitId,
      workUnitEpoch: a.workUnitEpoch,
      triggerId: a.triggerId,
      reportArtifactHash: a.reportArtifactHash,
      reportContent: this.artifacts.read(a.reportArtifactHash).toString('utf8'),
      candidateTurnId: a.candidateTurnId,
      candidateArtifactHash: a.candidateArtifactHash,
      candidateContent: this.artifacts.read(a.candidateArtifactHash).toString('utf8'),
      inputVersion: a.inputVersion,
      contractVersion: a.contractVersion,
      authorizationVersion: a.authorizationVersion,
      assurance: a.assurance,
      checkCoverage: a.checkCoverage,
    };
  }
  private verifyOne(a: ReasoningAutoAdvisory) {
    this.artifacts.read(a.reportArtifactHash);
    this.artifacts.read(a.candidateArtifactHash);
    const unit = this.host.unit(a.taskId, a.workUnitId);
    this.artifacts.read(unit.configArtifactHash);
    const trigger = this.store.getRecord<ReasoningAutoTrigger>(
      'reasoning-auto-trigger',
      a.triggerId,
    );
    if (!trigger) fail('AUTO_TRIGGER_NOT_FOUND', 'No registered trigger backs this advisory');
    this.artifacts.read(trigger.artifactHash);
    for (const hash of trigger.sourceArtifactHashes) this.artifacts.read(hash);
    if (a.disposition) this.artifacts.read(a.disposition.artifactHash);
  }
  verify(task: Task) {
    if (this.advisories(task.id).some((a) => a.status === 'PENDING'))
      fail(
        'REASONING_DISPOSITION_REQUIRED',
        'The root must explicitly dispose the unverified advisory before final acceptance',
      );
    for (const a of this.advisories(task.id).filter((a) => a.status === 'DISPOSITIONED'))
      this.verifyOne(a);
  }
  reportHashes(taskId: string) {
    return this.advisories(taskId)
      .filter((a) => a.status === 'DISPOSITIONED')
      .map((a) => a.reportArtifactHash);
  }
  private cancelResponse(a: ReasoningAutoAdvisory) {
    if (!a.responseOperationId) return [];
    const op = this.store.getRecord<Operation>('operation', a.responseOperationId);
    if (
      op?.id !== a.responseOperationId ||
      op.taskId !== a.taskId ||
      !['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(op.status)
    )
      return [];
    const turn = userTurnForYield(this.store, a.taskId, op.id, a);
    if (
      !turn?.reasoningAdvisory ||
      canonicalJson(turn.reasoningAdvisory) !== canonicalJson(this.marker(a))
    )
      return [];
    if (op.status === 'ADMITTED') yieldUnreleasedUserTurn(this.store, turn);
    return [op.id];
  }
  cancelUnit(unit: ReasoningWorkUnit) {
    const a = this.store.getRecord<ReasoningAutoAdvisory>(
      'reasoning-auto-advisory',
      unit.autoTriggerId!,
    );
    if (a?.taskId === unit.taskId && a.workUnitId === unit.workUnitId && a.status === 'PENDING') {
      this.cancelResponse(a);
      a.status = 'CANCELLED';
      this.store.putRecord('reasoning-auto-advisory', a.triggerId, a);
    }
    if (unit.dialogue) this.dialogueTransition(unit, 'CANCELLED', 'USER_CANCELLED');
    else if (unit.autoTriggerId)
      this.status(unit.taskId, unit.autoTriggerId, 'CANCELLED', 'USER_CANCELLED');
    if (unit.consumer) this.host.consumerWait?.(unit.taskId, unit.consumer, null, unit.workUnitId);
  }
  sync(task: Task) {
    for (const a of this.records(task.id)) {
      if (a.status === 'PENDING' && !this.fresh(a, task)) {
        this.cancelResponse(a);
        a.status = 'STALE';
        this.store.putRecord('reasoning-auto-advisory', a.triggerId, a);
        if (a.consumer) this.host.consumerWait?.(task.id, a.consumer, null, a.workUnitId);
      }
    }
  }
  artifactReferenced(hash: string) {
    return (
      this.store
        .listRecords<ReasoningAutoTrigger>('reasoning-auto-trigger')
        .some((t) => t.artifactHash === hash) ||
      this.store
        .listRecords<ReasoningAutoAdvisory>('reasoning-auto-advisory')
        .some((a) =>
          [a.reportArtifactHash, a.candidateArtifactHash, a.disposition?.artifactHash].includes(
            hash,
          ),
        ) ||
      this.store
        .listRecords<ReasoningPolicy>('reasoning-policy')
        .some((p) => p.artifactHash === hash)
    );
  }
}
