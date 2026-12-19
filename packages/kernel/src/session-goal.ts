import { randomUUID } from 'node:crypto';
import { HoraeError, type Task } from '../../contracts/src/index.js';
import {
  AdvanceGoalInputSchema,
  GoalCommandSchema,
  type SessionGoal,
} from '../../contracts/src/session-goal.js';
import type { UserRunRecord, UserTaskState } from '../../contracts/src/user-task.js';
import type { Store } from '../../storage/src/index.js';
import { readGoal, setGoalState, writeGoal } from './session-goal-accounting.js';

import {
  pauseForRestart,
  readOrchestrationSession,
  type OrchestrationRun,
  type OrchestrationTasks,
} from './orchestration-session.js';

function fail(code: string): never {
  throw new HoraeError(code, code);
}

export class GoalAuthority {
  constructor(
    private readonly store: Store,
    private readonly write: <T>(action: () => T) => T,
    private readonly tasks: OrchestrationTasks & { userStop(input: unknown): unknown },
  ) {}

  private state(taskId: string) {
    return readOrchestrationSession(this.store, taskId);
  }

  list(): SessionGoal[] {
    return this.store.listRecords<SessionGoal>('session-goal');
  }

  suspendForShutdown(): string[] {
    return this.write(() =>
      this.list().map((goal) => {
        const { task, run } = this.state(goal.taskId);
        pauseForRestart(
          this.store,
          this.tasks,
          task,
          run,
          goal.state === 'ACTIVE' && goal.managedRunId === run?.id,
        );
        return task.id;
      }),
    );
  }

  manage(raw: unknown): SessionGoal | SessionGoal[] | null {
    const input = GoalCommandSchema.parse(raw);
    if (input.action === 'list') return this.list();
    if (input.action === 'get') {
      this.state(input.taskId);
      return readGoal(this.store, input.taskId);
    }
    return this.write(() => {
      const { task, run } = this.state(input.taskId);
      const current = readGoal(this.store, task.id);
      if ((current?.revision ?? null) !== input.expectedRevision) fail('GOAL_REVISION_CONFLICT');
      if (input.action === 'set') return this.set(task, run ?? null, current, input);
      if (!current) fail('GOAL_NOT_FOUND');
      if (current.state === 'COMPLETE') fail('GOAL_ALREADY_COMPLETE');
      if (current.state === 'CANCELLED') fail('GOAL_CANCELLED');
      const ref = { taskId: task.id, expectedRevision: task.revision };
      if (input.action === 'cancel') {
        if (
          run &&
          run.id === current.managedRunId &&
          run.state !== 'STOPPED' &&
          !['CANCELLED', 'ACCEPTED'].includes(task.status)
        )
          this.tasks.userStop({
            ...ref,
            expectedRunId: run.id,
            expectedOwnerEpoch: task.ownerEpoch,
            action: 'INTERRUPT',
          });
        return setGoalState(this.store, current, 'CANCELLED', 'USER_CANCELLED');
      }
      if (input.action === 'resume') {
        if (current.tokenBudget !== null && current.tokensUsed >= current.tokenBudget)
          fail('GOAL_TOKEN_BUDGET_EXHAUSTED');
        if (current.state === 'ACTIVE') return current;
        if (!run || run.state === 'STOPPED' || run.id === current.managedRunId)
          current.observedRunId = null;
        return setGoalState(this.store, current, 'ACTIVE', null);
      }
      if (current.managedRunId && run?.id === current.managedRunId && run.state === 'ACTIVE')
        this.tasks.userPause(ref);
      if (input.action === 'pause')
        return setGoalState(this.store, current, 'PAUSED', 'USER_PAUSED');
      return setGoalState(
        this.store,
        current,
        input.action === 'block' ? 'BLOCKED' : 'COMPLETE',
        input.reason,
      );
    });
  }

  private set(
    task: Task,
    run: UserRunRecord | null,
    current: SessionGoal | null,
    input: Extract<ReturnType<typeof GoalCommandSchema.parse>, { action: 'set' }>,
  ) {
    if (['CANCELLED', 'ACCEPTED'].includes(task.status)) fail('TASK_STOPPED');
    const now = new Date().toISOString();
    const goal: SessionGoal =
      current && current.state !== 'COMPLETE' && current.state !== 'CANCELLED'
        ? current
        : {
            id: randomUUID(),
            taskId: task.id,
            revision: current?.revision ?? 0,
            objective: input.objective,
            state: 'ACTIVE',
            reason: null,
            tokenBudget: null,
            tokensUsed: 0,
            tokensReserved: 0,
            continuationLimit: 16,
            continuations: 0,
            maxSteps: 8,
            observedRunId: run?.state === 'ACTIVE' ? run.id : null,
            managedRunId: null,
            finalMessageId: null,
            createdAt: now,
            updatedAt: now,
          };
    goal.objective = input.objective;
    if (input.tokenBudget !== undefined) goal.tokenBudget = input.tokenBudget;
    if (input.continuationLimit !== undefined) goal.continuationLimit = input.continuationLimit;
    if (input.maxSteps !== undefined) goal.maxSteps = input.maxSteps;
    goal.revision++;
    return writeGoal(this.store, goal, 'state');
  }

  advance(raw: unknown): OrchestrationRun | null {
    const input = AdvanceGoalInputSchema.parse(raw);
    return this.write(() => {
      const goal = readGoal(this.store, input.taskId);
      if (goal?.state !== 'ACTIVE' || goal.revision !== input.expectedRevision) return null;
      const { task, run } = this.state(input.taskId);
      if (task.revision !== input.expectedTaskRevision) return null;
      return this.advanceCurrent(goal, task, run ?? null, input.preflightError);
    });
  }

  private advanceCurrent(
    goal: SessionGoal,
    task: Task,
    run: UserRunRecord | null,
    preflightError?: string,
  ) {
    const stop = (state: SessionGoal['state'], reason: string) => {
      setGoalState(this.store, goal, state, reason);
      return null;
    };
    if (['CANCELLED', 'ACCEPTED'].includes(task.status)) return stop('BLOCKED', 'TASK_STOPPED');
    if (
      ['UNKNOWN_EFFECT_OR_BILL', 'COST_BOUND_EXCEEDED', 'COST_PROFILE_BOUND_EXCEEDED'].includes(
        task.stopReason ?? '',
      )
    )
      return stop('BLOCKED', task.stopReason!);
    if (run?.state === 'PAUSING') return null;
    if (run?.state === 'ACTIVE' && goal.managedRunId !== run.id) {
      if (goal.observedRunId !== run.id) {
        goal.observedRunId = run.id;
        writeGoal(this.store, goal, 'run');
      }
      return null;
    }
    if (preflightError) return stop('BLOCKED', preflightError);
    if (run?.state === 'ACTIVE') return { view: this.tasks.view(task.id), runId: run.id };
    const ref = { taskId: task.id, expectedRevision: task.revision };
    try {
      if (run?.state === 'PAUSED') {
        if (
          run.id !== goal.managedRunId ||
          (run.reason !== 'PROCESS_RESTART' && goal.observedRunId === run.id)
        )
          return stop('PAUSED', run.reason ?? 'USER_PAUSED');
        const view = this.tasks.userResume({ ...ref, runId: run.id });
        goal.observedRunId = run.id;
        writeGoal(this.store, goal, 'run');
        return { view, runId: run.id };
      }
      if (
        run &&
        goal.observedRunId === run.id &&
        !['DELIVERED', 'STEP_LIMIT', 'INPUT_QUEUED'].includes(run.reason ?? '')
      )
        return stop(
          run.reason === 'USER_INTERRUPTED' ? 'PAUSED' : 'BLOCKED',
          run.reason ?? 'RUN_STOPPED',
        );
      if (goal.tokenBudget !== null && goal.tokensUsed >= goal.tokenBudget)
        return stop('BUDGET_EXHAUSTED', 'TOKEN_BUDGET_EXHAUSTED');
      if (goal.continuations >= goal.continuationLimit)
        return stop('BLOCKED', 'CONTINUATION_LIMIT');
      const view = this.tasks.userStart({ ...ref, maxSteps: goal.maxSteps });
      const runId = this.store.getRecord<UserTaskState>('user-state', task.id)?.runId;
      if (!runId) fail('GOAL_RUN_REQUIRED');
      goal.continuations++;
      goal.observedRunId = goal.managedRunId = runId;
      writeGoal(this.store, goal, 'run');
      return { view, runId };
    } catch (error) {
      if (!(error instanceof HoraeError) || error.code === 'GOAL_RUN_REQUIRED') throw error;
      if (['SUBMISSION_PENDING', 'VERSION_CONFLICT', 'RUN_ACTIVE'].includes(error.code))
        return null;
      return stop('BLOCKED', error.code);
    }
  }
}
