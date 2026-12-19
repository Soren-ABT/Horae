import { EvaluationTrialAuthority } from './evaluation-trials.js';

import { RuntimeAuthority } from './runtime-state.js';
import { randomUUID } from 'node:crypto';

import {
  type Command,
  type Operation,
  type Task,
  type ModelExecutionRecord,
} from '../../contracts/src/index.js';

import { ArtifactStore, type Store } from '../../storage/src/index.js';

import type { TaskTransitionPort } from './task-transition-types.js';
import type { UserRunRecord, UserTaskState } from '../../contracts/src/user-task.js';
/** operation rules, invoked synchronously inside the caller's authority transaction. */
export class OperationTransitions {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: Pick<
      TaskTransitionPort,
      | 'memoryMaintenanceCurrent'
      | 'active'
      | 'costBoundViolated'
      | 'fail'
      | 'view'
      | 'save'
      | 'op'
      | 'operations'
    >,
  ) {}
  admit(
    task: Task,
    command: Extract<Command, { type: 'operation.admit' }>,
    modelAuthority: boolean,
  ): void {
    if (command.payload.capability === 'model.generate')
      new EvaluationTrialAuthority(this.store, this.artifacts).assertCanIssue(task.id);
    const maintenance =
      modelAuthority &&
      this.host.memoryMaintenanceCurrent(
        task,
        (command.payload.arguments as { contextJobId?: string }).contextJobId,
      );
    if (!maintenance) this.host.active(task);
    if (this.host.costBoundViolated(task.id))
      this.host.fail(
        'BUDGET_EXCEEDED',
        'Adapter cost-bound violation requires governance repair before new work',
      );
    const p = command.payload;
    if (this.store.getRecord('operation', p.operationId))
      this.host.fail('ID_CONFLICT', 'Operation ID already exists');
    if (!task.allowedCapabilities.includes(p.capability))
      this.host.fail('PERMISSION_DENIED', 'Capability is not currently granted');
    if (p.capability === 'model.generate' && !modelAuthority)
      this.host.fail(
        'TRUSTED_MODEL_PATH_REQUIRED',
        'Model admission requires verified request and price binding',
      );
    if (
      p.capability !== 'fixture.produce' &&
      !(p.capability === 'model.generate' && modelAuthority)
    )
      this.host.fail('CAPABILITY_UNAVAILABLE', 'No verified adapter for this capability');
    if (p.capability === 'fixture.produce' && task.modelBinding.provider !== 'mock')
      this.host.fail(
        'BUDGET_UNIT_MISMATCH',
        'Fixture effects cannot spend a model currency budget',
      );
    if (p.capability === 'fixture.produce' && p.reserve < 1)
      this.host.fail(
        'RESERVATION_TOO_SMALL',
        'The trusted fixture adapter requires at least one accounting unit',
      );
    if (
      this.host
        .operations(task.id)
        .some(
          (op) =>
            op.resourceKey === p.resourceKey &&
            ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(op.status),
        )
    ) {
      this.host.fail('RESOURCE_BUSY', 'An unresolved operation owns this resource');
    }
    if (this.host.view(task.id).budget.available < p.reserve) {
      task.status = 'BUDGET_EXHAUSTED';
      task.stopReason = 'BUDGET_EXHAUSTED';
      this.host.save(task, 'AdmissionDenied', {
        reason: task.stopReason,
        operationId: p.operationId,
      });
      return;
    }
    const op: Operation = {
      id: p.operationId,
      taskId: task.id,
      attemptId: randomUUID(),
      ownerEpoch: task.ownerEpoch,
      authorizationVersion: task.authorizationVersion,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      capability: p.capability,
      resourceKey: p.resourceKey,
      reserve: p.reserve,
      actualCost: null,
      status: 'ADMITTED',
      effectOutcome: null,
      arguments: p.arguments,
      replayPolicy: p.replayPolicy,
    };
    this.store.putRecord('operation', op.id, op);
    this.store.putRecord('outbox', op.id, {
      operationId: op.id,
      taskId: task.id,
      status: 'PENDING',
    });
    if (!maintenance) {
      task.status = 'RUNNING';
      task.stopReason = null;
    }
    this.host.save(task, 'OperationAdmitted', { operationId: op.id, reserve: op.reserve });
    return;
  }
  dispatch(
    task: Task,
    command: Extract<Command, { type: 'operation.dispatch' }>,
    modelAuthority: boolean,
  ): void {
    const maintenance =
      modelAuthority &&
      this.host.memoryMaintenanceCurrent(
        task,
        (this.host.op(task.id, command.payload.operationId).arguments as { contextJobId?: string })
          .contextJobId,
      );
    if (!maintenance) this.host.active(task);
    if (this.host.costBoundViolated(task.id))
      this.host.fail('BUDGET_EXCEEDED', 'Adapter cost-bound violation blocks new releases');
    const op = this.host.op(task.id, command.payload.operationId);
    if (op.capability === 'model.generate' && !modelAuthority)
      this.host.fail(
        'TRUSTED_MODEL_PATH_REQUIRED',
        'Model release requires current connection validation',
      );
    if (op.status !== 'ADMITTED')
      this.host.fail('REPLAY_UNSAFE', 'Only an un-dispatched operation may be released');
    if (!task.allowedCapabilities.includes(op.capability))
      this.host.fail('PERMISSION_DENIED', 'Capability revoked before release');
    if (op.inputVersion !== task.inputVersion || op.contractVersion !== task.contractVersion)
      this.host.fail('STALE_INPUT', 'Operation inputs are stale');
    op.status = 'DISPATCHED';
    op.effectOutcome = 'UNKNOWN';
    op.ownerEpoch = task.ownerEpoch;
    op.authorizationVersion = task.authorizationVersion;
    this.store.putRecord('operation', op.id, op);
    this.store.putRecord('outbox', op.id, {
      operationId: op.id,
      taskId: task.id,
      status: 'RELEASED',
    });
    this.host.save(task, 'OperationReleased', { operationId: op.id });
    return;
  }
  settle(
    task: Task,
    command: Extract<Command, { type: 'operation.settle' }>,
    modelAuthority: boolean,
  ): void {
    const p = command.payload;
    const op = this.host.op(task.id, p.operationId);
    if (op.capability === 'agent.delegate')
      this.host.fail(
        'SUBAGENT_AUTHORITY_REQUIRED',
        'Subagent cost and result must come from its child ledger',
      );
    if (op.capability === 'model.generate' && !modelAuthority)
      this.host.fail(
        'TRUSTED_MODEL_PATH_REQUIRED',
        'Model settlement requires native evidence signoff',
      );
    if (!['DISPATCHED', 'UNKNOWN'].includes(op.status))
      this.host.fail('INVALID_TRANSITION', 'Operation cannot settle in its current state');
    if (
      op.effectOutcome !== null &&
      op.effectOutcome !== 'UNKNOWN' &&
      op.effectOutcome !== p.outcome
    )
      this.host.fail('EFFECT_CONFLICT', 'Reconciliation cannot rewrite a confirmed effect');
    if (op.actualCost !== null && p.actualCost !== op.actualCost)
      this.host.fail('COST_CONFLICT', 'Reconciliation cannot rewrite an already settled bill');
    if (p.artifactHash !== undefined) {
      if (op.artifactHash !== undefined && op.artifactHash !== p.artifactHash)
        this.host.fail(
          'RESULT_CONFLICT',
          'Reconciliation cannot replace an immutable operation result',
        );
      this.artifacts.read(p.artifactHash);
      op.artifactHash = p.artifactHash;
    }
    op.status = p.outcome === 'UNKNOWN' || p.actualCost === null ? 'UNKNOWN' : p.outcome;
    op.effectOutcome = p.outcome;
    if (op.actualCost === null && p.actualCost !== null) task.spent += p.actualCost;
    op.actualCost = p.actualCost;
    this.store.putRecord('operation', op.id, op);
    const unresolved = this.host.operations(task.id).some((o) => o.status === 'UNKNOWN');
    if (
      task.status !== 'CANCELLED' &&
      !this.host.memoryMaintenanceCurrent(
        task,
        (op.arguments as { contextJobId?: string }).contextJobId,
      )
    ) {
      if (unresolved) {
        task.status = 'BLOCKED';
        task.stopReason = 'UNKNOWN_EFFECT_OR_BILL';
      } else if (
        op.inputVersion === task.inputVersion &&
        op.contractVersion === task.contractVersion &&
        op.authorizationVersion === task.authorizationVersion &&
        new RuntimeAuthority(this.store, this.artifacts).current(
          this.store.getRecord<ModelExecutionRecord>('model-execution', op.id)?.originRuntime,
          task.id,
        )
      ) {
        /*
         * User tasks own their own status: applyUserResult writes READY or
         * BLOCKED after the turn settles. Forcing VERIFYING here left scoped
         * reasoning turns (which return before that settlement) showing a
         * review state with no candidate and no reviewer.
         */
        if (!this.store.getRecord('user-root', task.id)) {
          task.status = 'VERIFYING';
          task.stopReason = null;
        } else if (task.status === 'BLOCKED' && task.stopReason === 'UNKNOWN_EFFECT_OR_BILL') {
          const id = this.store.getRecord<UserTaskState>('user-state', task.id)?.runId;
          const run = id && this.store.getRecord<UserRunRecord>('user-run', id);
          if (
            run &&
            run.taskId === task.id &&
            run.state === 'PAUSED' &&
            run.reason === 'PROCESS_RESTART'
          ) {
            task.status = 'READY';
            task.stopReason = run.reason;
          }
        }
      }
    }
    if (p.actualCost !== null && p.actualCost > op.reserve) {
      if (task.status !== 'CANCELLED') {
        task.status = 'BLOCKED';
        task.stopReason = 'COST_BOUND_EXCEEDED';
      }
    }
    this.host.save(task, 'OperationSettled', {
      operationId: op.id,
      outcome: p.outcome,
      actualCost: p.actualCost,
      artifactHash: op.artifactHash ?? null,
    });
    return;
  }
}
