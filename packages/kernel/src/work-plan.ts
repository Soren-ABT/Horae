import { ObjectAuthority } from './object-state.js';
import { CoordinationValidationAuthority } from './coordination-validation.js';
import { RoleCalibrationAuthority } from './role-calibration.js';
import { decisionFeedback } from './work-decisions.js';
import { workTiming } from './work-timing.js';
import { validateWorkAssignments, observedWorkAction } from './work-plan-validation.js';
import { ComparisonExperienceAuthority } from './comparison-experience.js';
import { actionChoices } from './action-research.js';
import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  delegationPolicy,
  type HarnessPolicyManifest,
} from '../../contracts/src/runtime-learning.js';
import {
  WorkPlanInputSchema,
  type WorkPlanRecord,
  type CoordinationView,
  type CoordinationProposal,
} from '../../contracts/src/delegation.js';
import type { ClusterScope, ClusterTaskPacket } from '../../contracts/src/cluster.js';
import type { UserTaskState, WorkProposal } from '../../contracts/src/user-task.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
const hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
const clockAnchors = new WeakMap<Store, Map<string, { wall: number; monotonic: number }>>();
export const packetHash = (packet: ClusterTaskPacket) => hash(packet);
export function activeDelegationPolicy(store: Store, artifacts: ArtifactStore, taskId: string) {
  const state = store.getRecord<UserTaskState>('user-state', taskId);
  const policyHash =
    (state?.runId
      ? store.getRecord<{ policyHash: string }>('runtime-run-policy', state.runId)?.policyHash
      : null) ?? store.getRecord<{ hash: string }>('task-policy-selection', taskId)?.hash;
  if (!policyHash) return null;
  return delegationPolicy(
    JSON.parse(artifacts.read(policyHash).toString('utf8')) as HarnessPolicyManifest,
  );
}
export class WorkPlanAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  enabled(taskId: string) {
    return !!activeDelegationPolicy(this.store, this.artifacts, taskId)?.workPlans;
  }
  current(taskId: string) {
    return this.store.getRecord<WorkPlanRecord>('work-plan-current', taskId) ?? null;
  }
  deliveryGaps(task: Task, requireCurrentGeneration = true): string[] {
    if (!this.enabled(task.id)) return [];
    const plan = this.current(task.id);
    if (
      !plan ||
      plan.inputVersion !== task.inputVersion ||
      plan.contractVersion !== task.contractVersion ||
      plan.authorizationVersion !== task.authorizationVersion ||
      (requireCurrentGeneration &&
        plan.generation !==
          (this.store.getRecord<{ generation: number }>('task-runtime', task.id)?.generation ?? 0))
    )
      return ['CURRENT_WORK_PLAN_REQUIRED'];
    return [
      ...plan.assignments
        .filter((a) => a.owner === 'DEFERRED')
        .map((a) => 'DEFERRED:' + a.criterionId),
      ...plan.premises.filter((p) => p.status !== 'SUPPORTED').map((p) => 'PREMISE:' + p.id),
    ];
  }
  clock(task: Task) {
    const prior = this.store.getRecord<CoordinationView['clock']>('task-work-clock', task.id);
    const anchors =
      clockAnchors.get(this.store) ?? new Map<string, { wall: number; monotonic: number }>();
    clockAnchors.set(this.store, anchors);
    const anchor = anchors.get(task.id),
      monotonic = performance.now();
    const observedAt = Math.max(
      prior?.observedAt ?? 0,
      Date.now(),
      anchor ? anchor.wall + Math.max(0, Math.floor(monotonic - anchor.monotonic)) : 0,
    );
    anchors.set(task.id, { wall: observedAt, monotonic });
    const startedAt =
      prior?.startedAt ??
      (Number.isFinite(Date.parse(task.createdAt)) ? Date.parse(task.createdAt) : observedAt);
    const deadlineAt = prior?.deadlineAt ?? this.current(task.id)?.deadlineAt ?? null;
    const value = {
      startedAt,
      observedAt,
      deadlineAt,
      remainingMs: deadlineAt === null ? null : Math.max(0, deadlineAt - observedAt),
    };
    this.store.putRecord('task-work-clock', task.id, value);
    return value;
  }
  assertTime(task: Task) {
    if (this.enabled(task.id) && this.clock(task).remainingMs === 0)
      throw new HoraeError(
        'WORK_DEADLINE_REACHED',
        'The shared deadline prevents new work; retain completed candidates and settle current actions',
      );
  }
  put(task: Task, operationId: string, raw: unknown) {
    const input = WorkPlanInputSchema.parse(raw),
      previous = this.current(task.id);
    if ((previous?.version ?? null) !== input.expectedVersion)
      throw new HoraeError('WORK_PLAN_CONFLICT', 'Read the current plan before revising it');
    const criteria = task.criteria.map((c) => c.id);
    validateWorkAssignments(input, criteria);
    const inputVersions = [...input.inputs, ...input.works.flatMap((w) => w.inputVersions)];
    for (const premise of input.premises) {
      if (premise.status === 'SUPPORTED' && !premise.witnessHashes.length)
        throw new HoraeError(
          'PREMISE_WITNESS_REQUIRED',
          'Supported premises need readable original evidence; a label is not proof',
        );
      for (const witness of premise.witnessHashes) {
        const object = this.store.db
          .prepare<[string, number, string], { refId: string }>(
            `SELECT json_extract(json,'$.ref.id') AS refId FROM records WHERE kind='runtime-object'
            AND json_extract(json,'$.taskId')=? AND json_extract(json,'$.authorizationVersion')=?
            AND json_extract(json,'$.ref.version')=? ORDER BY id LIMIT 1`,
          )
          .get(task.id, task.authorizationVersion, witness);
        if (!object)
          throw new HoraeError(
            'PREMISE_WITNESS_UNAVAILABLE',
            'Index or read the authorized original before using it as a premise witness',
          );
        new ObjectAuthority(this.store, this.artifacts).get(task, null, object.refId, witness);
      }
    }
    const inputHashes = new Map<string, string>();
    for (const version of inputVersions) {
      const previousHash = inputHashes.get(version.id);
      if (previousHash !== undefined && previousHash !== version.artifactHash)
        throw new HoraeError(
          'WORK_INPUT_CONFLICT',
          'An input identifier must have one exact version in this plan',
        );
      inputHashes.set(version.id, version.artifactHash);
    }
    if (
      input.composition.some(
        (c) =>
          c.criterionIds.some((id) => !criteria.includes(id)) ||
          c.inputIds.some((id) => !inputHashes.has(id)),
      )
    )
      throw new HoraeError(
        'COMPOSITION_SCOPE_INVALID',
        'Combination checks must identify current root conditions and versioned inputs',
      );
    // Candidate quality cannot be retrofitted after observing the search outcome.
    const candidates = this.store.recordsForTask<{ taskId: string }>('candidate-version', task.id);
    if (
      candidates.length &&
      canonicalJson(previous?.objective ?? null) !== canonicalJson(input.objective)
    )
      throw new HoraeError(
        'QUALITY_OBJECTIVE_FROZEN',
        'Freeze the primary measurement before producing candidates',
      );
    const priorClock = this.store.getRecord<CoordinationView['clock']>('task-work-clock', task.id);
    if (priorClock?.deadlineAt && input.deadlineAt !== priorClock.deadlineAt)
      throw new HoraeError(
        'WORK_DEADLINE_FROZEN',
        'Replanning and switching cannot reset the shared deadline',
      );
    const data = {
      ...input,
      taskId: task.id,
      generation:
        this.store.getRecord<{ generation: number }>('task-runtime', task.id)?.generation ?? 0,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
      operationId,
    };
    const version = this.artifacts.put(canonicalJson(data)).hash;
    const createdSequence = this.store.appendEvent({
      taskId: task.id,
      type: 'WorkPlanRevised',
      payload: { version, previous: previous?.version ?? null },
    });
    const record: WorkPlanRecord = { ...data, version, createdSequence };
    this.store.putRecord('work-plan', version, record);
    this.store.putRecord('work-plan-current', task.id, record);
    new ObjectAuthority(this.store, this.artifacts).index(
      task,
      null,
      operationId,
      version,
      'tool-result',
      'work-plan.json',
    );
    this.clock(task);
    return record;
  }
  assertPacket(task: Task, packet: ClusterTaskPacket, scopeId: string) {
    if (!this.enabled(task.id)) return;
    const plan = this.current(task.id),
      work = plan?.works.find((w) => w.id === (packet.workId ?? scopeId));
    if (
      !plan ||
      plan.generation !==
        (this.store.getRecord<{ generation: number }>('task-runtime', task.id)?.generation ?? 0) ||
      plan.inputVersion !== task.inputVersion ||
      plan.contractVersion !== task.contractVersion ||
      plan.authorizationVersion !== task.authorizationVersion ||
      packet.planVersion !== plan.version ||
      !work ||
      work.id !== scopeId
    )
      throw new HoraeError(
        'WORK_PLAN_REQUIRED',
        'Dispatch against the current plan and its exact work item',
      );
    if (
      canonicalJson([...packet.criterionIds].sort()) !==
        canonicalJson([...work.criterionIds].sort()) ||
      packet.purpose !== work.purpose ||
      packet.method !== work.method ||
      canonicalJson(packet.inputVersions ?? []) !== canonicalJson(work.inputVersions)
    )
      throw new HoraeError(
        'WORK_PACKET_MISMATCH',
        'Packet conditions, purpose, method and input versions must match its planned work',
      );
    if ((packet.inputVersions ?? []).some((i) => !packet.artifactHashes.includes(i.artifactHash)))
      throw new HoraeError(
        'WORK_INPUT_UNREACHABLE',
        'Every declared input must be included as a readable packet artifact',
      );
    if (
      !packet.deliverable ||
      (packet.premiseIds ?? []).some((id) => !plan.premises.some((p) => p.id === id)) ||
      (packet.compositionCheckIds ?? []).some((id) => !plan.composition.some((c) => c.id === id))
    )
      throw new HoraeError(
        'WORK_PACKET_INCOMPLETE',
        'Name the deliverable, shared premises and combination checks',
      );
  }
  receive(task: Task, scope: ClusterScope | null, operationId: string, proposal: WorkProposal) {
    const c = proposal.coordination;
    if (!this.enabled(task.id)) {
      if (c)
        throw new HoraeError(
          'DELEGATION_POLICY_REQUIRED',
          'Select the experimental v5 policy to use coordinated work plans',
        );
      return;
    }
    const scopeId = scope?.id ?? null;
    const actual = observedWorkAction(proposal);
    const decision: NonNullable<CoordinationProposal['decision']> = c?.decision ?? {
      action: actual,
      criterionIds: scope?.packet.criterionIds ?? task.criteria.map((criterion) => criterion.id),
      reason: proposal.message.slice(0, 2048),
      expectedContribution: 'NOT_PREREGISTERED',
      estimatedCalls: 0,
      missingInputs: [],
      coupledWork: false,
    };
    const proposalDigest = hash(proposal);
    const blockedReason = this.store.transaction(() => {
      const prior = this.store.getRecord<Record<string, unknown>>('work-decision', operationId);
      if (prior) {
        if (prior.taskId !== task.id || prior.scopeId !== scopeId)
          throw new HoraeError(
            'DECISION_SCOPE_CONFLICT',
            'The decision belongs to another task or work unit',
          );
        // Legacy receipts only attest to the recorded decision fields.
        const same =
          prior.proposalDigest !== undefined
            ? prior.proposalDigest === proposalDigest
            : prior.actualAction === actual &&
              Object.entries(decision).every(
                ([key, value]) =>
                  !Object.hasOwn(prior, key) || canonicalJson(prior[key]) === canonicalJson(value),
              );
        if (!same)
          throw new HoraeError(
            'DECISION_PROPOSAL_CONFLICT',
            'This operation already recorded a different decision',
          );
        return null;
      }
      if (proposal.kind === 'candidate' && c?.comparisons?.some((item) => item.kind === 'PREDICT'))
        throw new HoraeError(
          'COMPARISON_PREDICTION_LATE',
          'Record the prediction in an earlier return, before generating the result',
        );
      if (
        decision.criterionIds.some((id) => !task.criteria.some((criterion) => criterion.id === id))
      )
        throw new HoraeError(
          'DECISION_CONDITION_UNKNOWN',
          'Decision must refer to root conditions',
        );
      if (
        ['OBLIGATION_RULES', 'DISCRIMINATION_RULES'].includes(
          activeDelegationPolicy(this.store, this.artifacts, task.id)?.decisions ?? '',
        ) &&
        (decision.missingInputs.length || decision.coupledWork) &&
        (decision.action === 'DELEGATE' ||
          (proposal.kind === 'cluster' && proposal.cluster?.kind === 'spawn'))
      )
        throw new HoraeError(
          'DECISION_READ_OR_CONTINUE',
          'Resolve missing inputs and keep tightly coupled work with its executor',
        );
      if (c?.plan) {
        if (scope)
          throw new HoraeError(
            'WORK_PLAN_ROOT_ONLY',
            'Workers negotiate their packet; only the root revises the plan',
          );
        this.put(task, operationId, c.plan);
      }
      let blocked: string | null = null;
      if (scope && c?.response) {
        if (c.response.packetHash !== packetHash(scope.packet))
          throw new HoraeError('WORK_PACKET_CONFLICT', 'Respond to the current packet');
        this.store.putRecord('work-contract-response', `${scope.id}:${scope.epoch}`, {
          taskId: task.id,
          scopeId,
          epoch: scope.epoch,
          operationId,
          ...c.response,
        });
        if (c.response.status !== 'ACCEPT') {
          blocked = 'WORK_' + c.response.status;
          this.store.putRecord('cluster-scope', scope.id, {
            ...scope,
            state: 'BLOCKED',
            reason: blocked,
          });
        }
      }
      if (
        scope?.packet.planVersion &&
        !this.store.getRecord('work-contract-response', `${scope.id}:${scope.epoch}`)
      )
        throw new HoraeError(
          'WORK_RESPONSE_REQUIRED',
          'Accept the packet or report the missing input in this normal return',
        );
      const createdSequence = this.store.appendEvent({
        taskId: task.id,
        type: 'WorkDecisionRecorded',
        payload: { operationId, scopeId },
      });
      this.store.putRecord('work-decision', operationId, {
        choiceContext: this.store.getRecord(
          'work-action-snapshot',
          task.id + ':' + (scopeId ?? 'root'),
        ),
        taskId: task.id,
        scopeId,
        operationId,
        createdSequence,
        proposalDigest,
        planVersion: this.current(task.id)?.version ?? null,
        ...decision,
        actualAction: actual,
        matches: decision.action === actual,
        outcome: 'PENDING',
      });
      if (!blocked && c?.comparisons)
        new ComparisonExperienceAuthority(this.store, this.artifacts).apply(
          task,
          scopeId,
          operationId,
          c.comparisons,
        );
      if (!blocked && c?.validation)
        new CoordinationValidationAuthority(this.store, this.artifacts).record(
          task,
          scopeId,
          operationId,
          c.validation,
        );
      return blocked;
    });
    if (scope && blockedReason) {
      scope.state = 'BLOCKED';
      scope.reason = blockedReason;
    }
  }
  view(
    task: Task,
    scopeId: string | null = null,
    detail: 'CONTEXT' | 'DESKTOP' = 'DESKTOP',
  ): CoordinationView {
    const plan = this.current(task.id),
      stale =
        !!plan &&
        (plan.generation !==
          (this.store.getRecord<{ generation: number }>('task-runtime', task.id)?.generation ??
            0) ||
          plan.inputVersion !== task.inputVersion ||
          plan.contractVersion !== task.contractVersion ||
          plan.authorizationVersion !== task.authorizationVersion);
    const scopes = this.store.recordsForTask<ClusterScope>('cluster-scope', task.id);
    const conflicts = this.store
      .recordsForTask<{
        taskId: string;
        scopeId: string;
        epoch: number;
        status: string;
        reason: string;
      }>('work-contract-response', task.id)
      .filter(
        (r) =>
          r.status !== 'ACCEPT' && scopes.some((s) => s.id === r.scopeId && s.epoch === r.epoch),
      )
      .map((r) => ({ scopeId: r.scopeId, status: r.status, reason: r.reason }));
    const coverage = task.criteria.map((c) => {
      const a = plan?.assignments.find((a) => a.criterionId === c.id);
      return {
        criterionId: c.id,
        owner: a?.owner ?? 'UNASSIGNED',
        workIds: a?.workIds ?? [],
        status: stale
          ? 'STALE'
          : !a
            ? 'UNASSIGNED'
            : a.owner === 'DEFERRED'
              ? 'DEFERRED'
              : 'ASSIGNED_NOT_PROVEN',
      };
    });
    const clock = this.clock(task);
    const checks = new CoordinationValidationAuthority(this.store, this.artifacts).summary(task);
    const nextAction =
      clock.remainingMs === 0
        ? 'STOP'
        : conflicts.length || plan?.premises.some((p) => p.status === 'CONTESTED')
          ? 'READ'
          : !plan || stale
            ? 'PLAN'
            : scopes.some((s) => s.state === 'CANDIDATE' && !s.resolution)
              ? 'INTEGRATE'
              : checks.some((c) => c.status !== 'PASS')
                ? 'VERIFY_BEFORE_DELIVERY'
                : checks.length
                  ? 'DELIVER_OR_IMPROVE'
                  : 'CONTINUE';
    const choices = actionChoices(
      this.store,
      task,
      scopeId,
      plan,
      checks,
      activeDelegationPolicy(this.store, this.artifacts, task.id)?.decisions ?? 'CURRENT',
      this.artifacts,
    );
    const choiceHash = this.artifacts.put(canonicalJson(choices)).hash;
    this.store.putRecord('work-action-snapshot', task.id + ':' + (scopeId ?? 'root'), {
      ...choices,
      hash: choiceHash,
      taskId: task.id,
      scopeId,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
    });
    return {
      actionChoices: choices,
      checks,
      decisions: decisionFeedback(this.store, task.id, scopeId).slice(
        detail === 'CONTEXT' ? -3 : -32,
      ),
      roleSuggestions: scopeId
        ? []
        : new RoleCalibrationAuthority(this.store, this.artifacts).suggestions(task),
      ...(detail === 'DESKTOP' ? { timing: workTiming(this.store, task.id) } : {}),
      enabled: this.enabled(task.id),
      plan: scopeId ? null : plan,
      stale,
      coverage,
      conflicts: scopeId ? conflicts.filter((c) => c.scopeId === scopeId) : conflicts,
      nextAction,
      clock,
      instruction:
        'Assignments establish coverage of the plan, not semantic truth. Resolve missing inputs before changing models. Keep tightly coupled work with its executor. Verify the combined result before delivery. Reserve closing calls. Accept or negotiate a packet in the normal return. Root owns planning; context management only selects material. Exploration hides peer conclusions before first candidate; necessary constraints and corrections remain shared.',
      comparisons: new ComparisonExperienceAuthority(this.store, this.artifacts)
        .view(task, scopeId)
        .slice(detail === 'CONTEXT' ? -4 : -16),
    };
  }
}
