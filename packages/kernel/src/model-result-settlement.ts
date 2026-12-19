import type { ModelResultFacts } from './user-result-types.js';

import { NativeSessionAuthority } from './native-session.js';

import { RuntimeAuthority } from './runtime-state.js';

import { ContextManagementAuthority } from './context-management.js';

import { ContextReadingAuthority } from './context-reading.js';

import {
  CommandSchema,
  canonicalJson,
  type Task,
  ModelResultSchema,
  type ModelExecutionRecord,
} from '../../contracts/src/index.js';

import { createPriceProfile } from '../../providers/src/billing.js';
import { ArtifactStore, type Store } from '../../storage/src/index.js';

import type { TaskView } from '../../contracts/src/task-view.js';
import type { ModelResultPort } from './model-lifecycle-types.js';
import { settleGoalTokens } from './session-goal-accounting.js';
import type {
  UserRunRecord,
  UserTaskState,
  UserTurnRecord,
} from '../../contracts/src/user-task.js';
/** Owns immutable model result accounting and current runtime follow-up in the original transaction. */
export class ModelResultSettlement {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: ModelResultPort,
  ) {}
  modelResult(raw: unknown, facts: ModelResultFacts): TaskView {
    canonicalJson(raw);
    const input = ModelResultSchema.parse(raw);
    return this.host.modelTransaction('result', input, () => {
      const task = this.host.task(input.taskId);
      this.host.fence(task, input);
      const execution = this.host.modelGet({
        taskId: input.taskId,
        operationId: input.operationId,
      });
      if (!execution) this.host.fail('NOT_FOUND', 'Prepared model operation not found');
      const accounting = createPriceProfile(execution.priceProfile);
      if (
        accounting.unit !== task.budgetUnit ||
        (facts.billing.status === 'UNPRICED' &&
          (accounting.unit !== 'modelCalls' || (!facts.terminal && !facts.requestRejected))) ||
        (facts.billing.status === 'KNOWN' && accounting.unit !== 'microUSD')
      )
        this.host.fail(
          'BUDGET_UNIT_MISMATCH',
          'Result accounting differs from its frozen task unit',
        );
      if (
        facts.streamArtifactHash !== input.streamArtifactHash ||
        facts.billing.profileHash !== execution.priceProfileHash
      )
        this.host.fail('RESULT_CONFLICT', 'Result facts differ from prepared binding');
      if (
        input.candidateArtifactHash !== undefined &&
        input.candidateArtifactHash !== facts.candidateArtifactHash
      )
        this.host.fail('RESULT_CONFLICT', 'Candidate assertion does not match native response');
      const previous = this.store.getRecord<ModelResultFacts>('model-result', input.operationId);
      if (previous) {
        if (previous.streamArtifactHash !== input.streamArtifactHash)
          this.host.fail('RESULT_CONFLICT', 'Model result is immutable');
        // Older builds stored only UNKNOWN for a refused HTTP request. Re-derive the
        // diagnosis from the same sealed stream, without dispatching or duplicating a message.
        const priorOp = this.host.operations(task.id).find((op) => op.id === input.operationId);
        if (
          priorOp?.status !== 'UNKNOWN' ||
          priorOp.actualCost !== null ||
          previous.failure ||
          !facts.failure ||
          previous.terminal ||
          !previous.hasErrors
        )
          return this.host.view(task.id);
        if (!facts.requestRejected || facts.billing.status !== 'UNPRICED') {
          this.store.putRecord('model-result', input.operationId, {
            ...previous,
            taskId: task.id,
            operationId: input.operationId,
            failure: facts.failure,
            ...(facts.requestRejected && { requestRejected: true }),
          });
          return this.host.view(task.id);
        }
      }
      const complete =
        facts.terminal &&
        !facts.hasErrors &&
        (facts.reason === 'complete' ||
          (!!facts.nativeCompletionHash && ['tool_calls', 'continuation'].includes(facts.reason)));
      const outcome = complete
        ? 'SUCCEEDED'
        : facts.terminal || facts.requestRejected
          ? 'FAILED'
          : 'UNKNOWN';
      this.host.apply(
        CommandSchema.parse({
          id: input.id,
          protocolVersion: 1,
          type: 'operation.settle',
          payload: {
            taskId: task.id,
            ownerEpoch: input.ownerEpoch,
            operationId: input.operationId,
            outcome,
            actualCost:
              facts.billing.status === 'KNOWN'
                ? facts.billing.costMicroUsd
                : facts.billing.status === 'UNPRICED'
                  ? 1
                  : null,
            ...(facts.candidateArtifactHash ? { artifactHash: facts.candidateArtifactHash } : {}),
          },
        }),
        true,
      );
      this.store.putRecord('model-result', input.operationId, {
        ...facts,
        operationId: input.operationId,
        taskId: task.id,
      });
      if (previous) {
        this.restoreRefusedTurn(task.id, execution);
        return this.host.view(task.id);
      }
      settleGoalTokens(this.store, execution, facts);
      if (this.host.expireScheduled(task.id)) return this.host.view(task.id);
      if (complete && facts.nativeCompletionHash) {
        const turn = execution.turnId
          ? this.store.getRecord<UserTurnRecord>('user-turn', execution.turnId)
          : undefined;
        // Bilateral native bodies deliberately reconstruct each seat from its
        // frozen snapshot. Their terminal evidence does not extend a session.
        if (execution.nativeSessionId || !turn?.reasoning?.dialogue)
          new NativeSessionAuthority(this.store, this.artifacts).commit(
            execution,
            facts.nativeCompletionHash,
          );
      }
      if (
        !new RuntimeAuthority(this.store, this.artifacts).current(execution.originRuntime, task.id)
      )
        return this.host.view(task.id);
      if (complete) new ContextReadingAuthority(this.store).settle(input.operationId);
      if (!execution.contextJobId) this.host.applyUserResult(task.id, input.operationId, facts);
      if (this.host.clusters().turn(input.operationId)) this.settleCluster(task, input.operationId);
      if (
        facts.billing.status === 'KNOWN' &&
        facts.billing.exceedsDeclaredTokenCeiling &&
        task.status !== 'CANCELLED'
      ) {
        // apply() loads its own task object; preserve its newly settled spend/revision.
        const current = this.host.task(task.id);
        current.status = 'BLOCKED';
        current.stopReason = 'COST_PROFILE_BOUND_EXCEEDED';
        this.host.save(current, 'ModelCostProfileBoundExceeded', {
          operationId: input.operationId,
        });
      }
      if (execution.contextJobId) this.settleContext(task, execution);
      return this.host.view(task.id);
    });
  }
  private restoreRefusedTurn(taskId: string, execution: ModelExecutionRecord) {
    const task = this.host.task(taskId);
    const state = this.store.getRecord<UserTaskState>('user-state', taskId);
    const run = state?.runId && this.store.getRecord<UserRunRecord>('user-run', state.runId);
    const turn =
      execution.turnId && this.store.getRecord<UserTurnRecord>('user-turn', execution.turnId);
    if (
      !run ||
      !turn ||
      run.id !== turn.runId ||
      run.state !== 'STOPPED' ||
      task.status !== 'BLOCKED' ||
      task.stopReason !== 'UNKNOWN_EFFECT_OR_BILL' ||
      turn.inputVersion !== task.inputVersion ||
      turn.contractVersion !== task.contractVersion
    )
      return;
    if (
      this.host
        .operations(taskId)
        .some((op) => ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(op.status)) ||
      this.host
        .toolRequests(taskId)
        .some((req) => ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(req.state)) ||
      this.host.costBoundViolated(taskId)
    )
      return;
    run.reason = 'MODEL_REQUEST_REJECTED';
    this.store.putRecord('user-run', run.id, run);
    task.status = 'READY';
    task.stopReason = run.reason;
    this.host.save(task, 'ModelRequestRefusalRecovered', { operationId: execution.operationId });
  }

  private settleCluster(task: Task, operationId: string) {
    const settled = this.host.task(task.id),
      state = this.host.userState(task.id),
      run = state.runId ? this.host.userRun(state.runId, task.id) : null;
    if (
      !['ACCEPTED', 'CANCELLED'].includes(settled.status) &&
      !this.host.operations(task.id).some((o) => o.status === 'UNKNOWN') &&
      !this.host.costBoundViolated(task.id)
    ) {
      if (run && run.state !== 'ACTIVE' && run.reason) {
        settled.stopReason = run.reason;
        settled.status = state.candidate
          ? 'READY'
          : [
                'STEP_LIMIT',
                'INPUT_QUEUED',
                'NEEDS_INPUT',
                'USER_PAUSED',
                'USER_INTERRUPTED',
                'PROCESS_RESTART',
              ].includes(run.reason)
            ? 'READY'
            : run.reason.includes('BUDGET')
              ? 'BUDGET_EXHAUSTED'
              : 'BLOCKED';
      } else if (run?.state === 'ACTIVE' && !state.candidate) {
        settled.status = this.host
          .operations(task.id)
          .some((o) => !this.host.clusters().turn(o.id) && o.status === 'DISPATCHED')
          ? 'RUNNING'
          : 'READY';
        settled.stopReason = null;
      }
      this.host.save(settled, 'ClusterResultAccounted', {
        operationId: operationId,
        rootRunId: run?.id ?? null,
        rootRunState: run?.state ?? null,
      });
    }
  }
  private settleContext(task: Task, execution: ModelExecutionRecord) {
    new ContextManagementAuthority(this.store, this.artifacts).observe(
      this.host.task(task.id),
      execution.operationId,
    );
    const state = this.host.userState(task.id),
      run = state.runId ? this.host.userRun(state.runId, task.id) : null;
    if (
      run?.state === 'PAUSING' &&
      !this.host.operations(task.id).some((o) => ['DISPATCHED', 'UNKNOWN'].includes(o.status)) &&
      !this.host
        .toolRequests(task.id)
        .some((r) => ['DISPATCHED', 'RECOVERY_REQUIRED'].includes(r.state))
    ) {
      run.state = 'PAUSED';
      this.store.putRecord('user-run', run.id, run);
      const current = this.host.task(task.id);
      if (!['ACCEPTED', 'CANCELLED'].includes(current.status)) {
        current.status = 'READY';
        current.stopReason = 'USER_PAUSED';
        this.host.save(current, 'ContextManagementPaused', {
          runId: run.id,
          jobId: execution.contextJobId,
        });
      }
    }
  }
}
