import { remainingReasoningSteps } from '../../contracts/src/reasoning-run-allowance.js';
import { cancelAdmittedOperation } from './operation-yield.js';
import { settledUserRunOutcome } from './task-run-record.js';
import { randomUUID } from 'node:crypto';
import { HoraeError, type Operation, type Task } from '../../contracts/src/index.js';
import type { CollaborationPlan } from '../../contracts/src/collaboration.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import {
  PauseUserTaskInputSchema,
  ResumeUserTaskInputSchema,
  StartUserTaskInputSchema,
  StopUserTaskInputSchema,
  USER_TASK_LIMITS,
  type UserRunRecord,
  type UserTaskRoot,
  type UserTaskState,
  type UserToolRequest,
  type UserTurnRecord,
} from '../../contracts/src/user-task.js';

interface RunControlRecords {
  getRecord<T>(kind: 'user-state' | 'runtime-deferred-review', id: string): T | undefined;
  putRecord(
    kind:
      'user-run' | 'user-state' | 'runtime-deferred-review' | 'operation' | 'outbox' | 'user-turn',
    id: string,
    value: unknown,
  ): void;
}

/** Complete authority reads. None may substitute a UI page for the task ledger. */
export interface RunControlReads {
  task(taskId: string): Task;
  root(taskId: string): UserTaskRoot;
  state(taskId: string): UserTaskState;
  run(runId: string, taskId: string): UserRunRecord;
  turns(taskId: string): UserTurnRecord[];
  operations(taskId: string): Operation[];
  operation(taskId: string, operationId: string): Operation;
  tools(taskId: string): UserToolRequest[];
  collaboration(taskId: string): CollaborationPlan | null;
  view(taskId: string): TaskView;
}

/** Explicit cross-domain admission and effects, invoked in the original transaction order. */
export interface RunControlHost {
  readonly ownerEpoch: number;
  write<T>(action: () => T): T;
  fence(task: Task, input: { ownerEpoch: number; expectedRevision: number }): void;
  active(task: Task): void;
  inboxPending(taskId: string): boolean;
  reasoningBlocks(taskId: string): boolean;
  advisoryPending(taskId: string): boolean;
  executionsPending(taskId: string): boolean;
  costBoundViolated(taskId: string): boolean;
  runtimeArchitecture(taskId: string): string | undefined;
  configureDeferredReview(input: unknown): void;
  requiredBudget(task: Task): number;
  workspaceCheckpoint(task: Task): UserTaskState['rootWorkspaceCheckpoint'];
  freezePolicyAllowsInspection(taskId: string, runId: string): boolean;
  save(task: Task, type: string, detail: unknown): void;
  controlTree(task: Task, action: 'PAUSE' | 'RESUME' | 'INTERRUPT', reason: string): void;
  clusterTurn(operationId: string): boolean;
  pauseArchitectureSwitch(taskId: string): void;
  invalidateTools(taskId: string, reason: string): void;
  cancelTask(task: Task): TaskView;
}

function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

/** Run authorization and control; it never releases an external model or tool effect. */
export class UserRunControl {
  constructor(
    private records: RunControlRecords,
    private read: RunControlReads,
    private host: RunControlHost,
  ) {}

  stopRun(task: Task, reason: string, cancelAdmitted: boolean): void {
    const state = this.records.getRecord<UserTaskState>('user-state', task.id);
    if (!state?.runId) return;
    const run = this.read.run(state.runId, task.id);
    if (!settledUserRunOutcome(run)) {
      run.state = 'STOPPED';
      run.reason = reason;
      this.records.putRecord('user-run', run.id, run);
    }
    if (cancelAdmitted)
      for (const turn of this.read.turns(task.id)) {
        const operation = this.read.operation(task.id, turn.operationId);
        if (cancelAdmittedOperation(this.records, task.id, operation)) {
          turn.status = 'SUPERSEDED';
          this.records.putRecord('user-turn', turn.id, turn);
        }
      }
  }

  start(raw: unknown, fromInbox = false): TaskView {
    const input = StartUserTaskInputSchema.parse(raw);
    return this.host.write(() => {
      const task = this.read.task(input.taskId);
      this.read.root(task.id);
      const state = this.read.state(task.id);
      this.host.fence(task, {
        ownerEpoch: task.ownerEpoch,
        expectedRevision: input.expectedRevision,
      });
      this.host.active(task);
      if (!fromInbox && this.host.inboxPending(task.id))
        fail('SUBMISSION_PENDING', 'Apply queued input before authorizing another run');
      if (this.host.reasoningBlocks(task.id))
        fail(
          'REASONING_DISPOSITION_REQUIRED',
          'Dispose or cancel the current reasoning work unit before starting a normal run',
        );
      if (this.host.advisoryPending(task.id))
        fail(
          'REASONING_DISPOSITION_REQUIRED',
          'Dispose the pending automatic advisory before authorizing a new run',
        );
      const collaboration = this.read.collaboration(task.id);
      if (collaboration?.state.phase === 'COMPLETE')
        fail(
          'COLLABORATION_COMPLETE',
          'Review the final candidate, add new input, or explicitly reconfigure collaboration',
        );
      if (this.host.executionsPending(task.id))
        fail(
          'UNRESOLVED_EXECUTION',
          'Reconcile existing executions before authorizing another run',
        );
      if (state.runId && this.read.run(state.runId, task.id).state !== 'STOPPED')
        fail('RUN_ACTIVE', 'Pause/resume the existing authorization first');
      if (
        this.read
          .operations(task.id)
          .some((o) => ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status))
      )
        fail('UNRESOLVED_OPERATION', 'Earlier effects or billing must be reconciled');
      if (this.host.costBoundViolated(task.id))
        fail('BUDGET_EXCEEDED', 'A prior cost bound was violated');
      const deferredReview = this.records.getRecord<{
        reviewer: unknown;
        rounds: number;
        reason: string;
      }>('runtime-deferred-review', task.id);
      if (deferredReview && this.host.runtimeArchitecture(task.id) === 'SINGLE') {
        this.host.configureDeferredReview({
          taskId: task.id,
          expectedRevision: task.revision,
          ...deferredReview,
        });
        this.records.putRecord('runtime-deferred-review', task.id, null);
        Object.assign(task, this.read.task(task.id));
        Object.assign(state, this.read.state(task.id));
      }
      if (this.read.view(task.id).budget.available < this.host.requiredBudget(task))
        fail('BUDGET_EXCEEDED', 'Not enough budget for one turn');
      if (
        state.nextTurnOrdinal > USER_TASK_LIMITS.turns ||
        state.nextMessageSequence > USER_TASK_LIMITS.messages
      )
        fail('TASK_LIMIT', 'Task history hard limit reached');
      const run: UserRunRecord = {
        id: randomUUID(),
        taskId: task.id,
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion,
        state: 'ACTIVE',
        reason: null,
        maxSteps: input.maxSteps,
        stepsAllocated: 0,
        runtimeOwnerEpoch: this.host.ownerEpoch,
      };
      if (
        this.host.freezePolicyAllowsInspection(task.id, run.id) &&
        !task.allowedCapabilities.includes('context.inspect')
      )
        task.allowedCapabilities.push('context.inspect');
      this.records.putRecord('user-run', run.id, run);
      if (state.runId === null && state.nextTurnOrdinal === 1 && state.nextMessageSequence === 1) {
        const checkpoint = this.host.workspaceCheckpoint(task);
        if (checkpoint) state.rootWorkspaceCheckpoint = checkpoint;
      }
      state.runId = run.id;
      state.candidate = null;
      this.records.putRecord('user-state', task.id, state);
      task.status = 'READY';
      task.stopReason = null;
      this.host.save(task, 'UserRunAuthorized', { runId: run.id, maxSteps: run.maxSteps });
      this.host.controlTree(task, 'RESUME', 'USER_STARTED');
      return this.read.view(task.id);
    });
  }

  stop(raw: unknown): TaskView {
    const input = StopUserTaskInputSchema.parse(raw);
    return this.host.write(() => {
      const task = this.read.task(input.taskId),
        state = this.read.state(task.id);
      this.read.root(task.id);
      if (task.ownerEpoch !== input.expectedOwnerEpoch || state.runId !== input.expectedRunId)
        fail('STALE_STOP_TARGET', 'Stop request targets an obsolete run or owner');
      if (input.expectedRevision !== undefined && task.revision !== input.expectedRevision)
        fail('VERSION_CONFLICT', 'Stop request is based on an old task revision');
      if (['ACCEPTED', 'CANCELLED'].includes(task.status)) {
        if (input.action === 'INTERRUPT')
          fail('TASK_STOPPED', 'A closed task cannot be reopened by an interrupt');
        return this.read.view(task.id);
      }
      if (input.action === 'CANCEL') return this.host.cancelTask(task);
      if (input.action === 'PAUSE')
        return state.runId
          ? this.pause({ taskId: task.id, expectedRevision: task.revision })
          : this.read.view(task.id);
      this.interrupt(task, state.runId, 'USER_INTERRUPTED');
      return this.read.view(task.id);
    });
  }

  expireScheduled(task: Task, runId: string): boolean {
    if (['CANCELLED', 'ACCEPTED'].includes(task.status)) return false;
    if (this.read.state(task.id).runId !== runId) return false;
    if (!['ACTIVE', 'PAUSING'].includes(this.read.run(runId, task.id).state)) return false;
    this.interrupt(task, runId, 'SCHEDULED_TIMEOUT');
    return true;
  }

  private interrupt(
    task: Task,
    runId: string | null,
    reason: 'USER_INTERRUPTED' | 'SCHEDULED_TIMEOUT',
  ) {
    this.host.controlTree(task, 'INTERRUPT', reason);
    this.stopRun(task, reason, true);
    this.host.invalidateTools(task.id, reason);
    task.ownerEpoch++;
    task.status = 'READY';
    task.stopReason = reason;
    this.host.save(task, 'UserRunInterruptRequested', { runId, reason });
  }

  pause(raw: unknown): TaskView {
    const input = PauseUserTaskInputSchema.parse(raw);
    return this.host.write(() => {
      const task = this.read.task(input.taskId),
        state = this.read.state(task.id);
      this.host.fence(task, {
        ownerEpoch: task.ownerEpoch,
        expectedRevision: input.expectedRevision,
      });
      this.host.pauseArchitectureSwitch(task.id);
      this.host.controlTree(task, 'PAUSE', 'USER_PAUSED');
      if (!state.runId) fail('RUN_NOT_FOUND', 'No authorized run');
      const run = this.read.run(state.runId, task.id);
      if (
        run.state === 'ACTIVE' ||
        (run.state === 'STOPPED' &&
          run.reason === 'STEP_LIMIT' &&
          this.read.tools(task.id).some((r) => r.state === 'QUEUED'))
      ) {
        run.state =
          this.read
            .operations(task.id)
            .some((o) => o.status === 'DISPATCHED' && !this.host.clusterTurn(o.id)) ||
          this.read.tools(task.id).some((r) => r.state === 'DISPATCHED')
            ? 'PAUSING'
            : 'PAUSED';
        run.reason = 'USER_PAUSED';
        this.records.putRecord('user-run', run.id, run);
        this.host.save(task, 'UserRunPauseRequested', { runId: run.id, state: run.state });
      }
      return this.read.view(task.id);
    });
  }

  resume(raw: unknown): TaskView {
    const input = ResumeUserTaskInputSchema.parse(raw);
    return this.host.write(() => {
      const task = this.read.task(input.taskId),
        state = this.read.state(task.id),
        run = this.read.run(input.runId, task.id);
      this.host.fence(task, {
        ownerEpoch: task.ownerEpoch,
        expectedRevision: input.expectedRevision,
      });
      this.host.active(task);
      if (this.host.executionsPending(task.id))
        fail('UNRESOLVED_EXECUTION', 'Reconcile existing executions before resuming');
      if (
        state.runId !== run.id ||
        run.taskId !== task.id ||
        run.state !== 'PAUSED' ||
        run.inputVersion !== task.inputVersion ||
        run.contractVersion !== task.contractVersion
      )
        fail('RUN_NOT_RESUMABLE', 'Run is not paused at the current input');
      if (this.read.operations(task.id).some((o) => ['DISPATCHED', 'UNKNOWN'].includes(o.status)))
        fail('UNRESOLVED_OPERATION', 'Reconcile unknown effects and billing first');
      if (this.host.costBoundViolated(task.id)) fail('BUDGET_EXCEEDED', 'Cost bound violation');
      const pending = this.read
        .turns(task.id)
        .some(
          (t) =>
            t.runId === run.id && this.read.operation(task.id, t.operationId).status === 'ADMITTED',
        );
      const pendingTool = this.read
        .tools(task.id)
        .some(
          (r) =>
            r.state === 'QUEUED' &&
            r.inputVersion === task.inputVersion &&
            r.authorizationVersion === task.authorizationVersion,
        );
      if (
        this.read
          .tools(task.id)
          .some(
            (r) =>
              ['DISPATCHED', 'RECOVERY_REQUIRED'].includes(r.state) &&
              r.inputVersion === task.inputVersion &&
              r.authorizationVersion === task.authorizationVersion,
          )
      )
        fail('UNRESOLVED_TOOL', 'Reconcile the interrupted local tool first');
      if (!pending && !pendingTool && remainingReasoningSteps(run) <= 0)
        fail('STEP_LIMIT', 'Prior authorization is exhausted');
      run.state = 'ACTIVE';
      run.reason = null;
      run.runtimeOwnerEpoch = this.host.ownerEpoch;
      this.records.putRecord('user-run', run.id, run);
      task.status = pending ? 'RUNNING' : 'READY';
      task.stopReason = null;
      this.host.save(task, 'UserRunResumed', { runId: run.id });
      this.host.controlTree(task, 'RESUME', 'USER_RESUMED');
      return this.read.view(task.id);
    });
  }
}
