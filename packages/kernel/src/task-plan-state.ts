import { requireTaskRun } from './task-run-record.js';
import { randomUUID } from 'node:crypto';
import { HoraeError, type Task } from '../../contracts/src/index.js';
import {
  ApplyTaskPlanInputSchema,
  GetTaskPlanInputSchema,
  TaskPlanSchema,
  type TaskPlanContext,
  type TaskPlan,
} from '../../contracts/src/task-plan.js';
import type { UserTaskState } from '../../contracts/src/user-task.js';
import type { Store } from '../../storage/src/index.js';

interface PlanReads {
  getRecord<T>(kind: 'task-plan' | 'user-state', id: string): T | undefined;
}

function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

function userTask(store: Store, taskId: string) {
  const task = store.getRecord<Task>('task', taskId);
  const state = store.getRecord<UserTaskState>('user-state', taskId);
  if (!task || !state) fail('USER_TASK_REQUIRED', '这个会话没有计划入口。');
  return { task, state };
}

export function taskPlanRecord(store: PlanReads, taskId: string): TaskPlan | null {
  const record = store.getRecord('task-plan', taskId);
  if (record === undefined) return null;
  const plan = TaskPlanSchema.parse(record);
  if (plan.taskId !== taskId) fail('PLAN_SCOPE_MISMATCH', '计划与会话的归属不一致。');
  return plan;
}

export function taskPlanMatchesInput(plan: TaskPlan, task: Task): boolean {
  return (
    plan.taskId === task.id &&
    plan.inputVersion === task.inputVersion &&
    plan.contractVersion === task.contractVersion &&
    plan.authorizationVersion === task.authorizationVersion
  );
}

export function taskPlanAllowsEffects(
  store: PlanReads,
  task: Task,
  plan = taskPlanRecord(store, task.id),
): boolean {
  if (!plan || plan.state === 'CLOSED') return true;
  return (
    plan.state === 'EXECUTING' &&
    plan.runId !== null &&
    plan.approvedRevision === plan.revision &&
    taskPlanMatchesInput(plan, task) &&
    store.getRecord<UserTaskState>('user-state', task.id)?.runId === plan.runId
  );
}

export function taskPlanContext(store: PlanReads, task: Task): TaskPlanContext | undefined {
  const plan = taskPlanRecord(store, task.id);
  if (!plan || plan.state === 'CLOSED' || !taskPlanMatchesInput(plan, task)) return undefined;
  return {
    revision: plan.revision,
    summary: plan.summary,
    items: plan.items,
    phase: taskPlanAllowsEffects(store, task, plan) ? 'EXECUTING' : 'PLANNING',
  };
}

export function getTaskPlan(store: Store, raw: unknown) {
  const { taskId } = GetTaskPlanInputSchema.parse(raw);
  userTask(store, taskId);
  return taskPlanRecord(store, taskId);
}

function retainItems(items: string[], previous: TaskPlan | null): TaskPlan['items'] {
  const available = new Map((previous?.items ?? []).map((item) => [item.id, item]));
  return items.map((text) => {
    const existing = [...available.values()].find((item) => item.text === text);
    if (!existing) return { id: randomUUID(), text, status: 'TODO' };
    available.delete(existing.id);
    return existing;
  });
}

/** The worker receipt transaction owns the plan and, for START, its authorized run. */
export function applyTaskPlan(
  store: Store,
  start: (input: { taskId: string; expectedRevision: number; maxSteps: number }) => void,
  raw: unknown,
): TaskPlan {
  const input = ApplyTaskPlanInputSchema.parse(raw);
  const { task, state } = userTask(store, input.taskId);
  if (task.status === 'CANCELLED' || task.status === 'ACCEPTED')
    fail('TASK_STOPPED', '已结束的任务不能修改计划。');
  const previous = taskPlanRecord(store, task.id);
  if (
    (previous?.version ?? 0) !== input.expectedVersion ||
    task.inputVersion !== input.expectedInputVersion ||
    task.contractVersion !== input.expectedContractVersion ||
    task.authorizationVersion !== input.expectedAuthorizationVersion
  )
    fail('PLAN_VERSION_CONFLICT', '计划或任务已更新，请重新载入后再提交。');
  const run = state.runId ? requireTaskRun(store, task.id, state.runId) : undefined;
  if (input.action !== 'SET_ITEM' && run && run.state !== 'STOPPED')
    fail('RUN_ACTIVE', '请先结束当前执行，再更改计划或授权。');

  const now = new Date().toISOString();
  let plan: TaskPlan;
  if (input.action === 'EDIT') {
    plan = {
      schemaVersion: 1,
      taskId: task.id,
      version: (previous?.version ?? 0) + 1,
      revision: (previous?.revision ?? 0) + 1,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
      state: 'DRAFT',
      summary: input.summary,
      items: retainItems(input.items, previous),
      approvedRevision: null,
      runId: null,
      updatedAt: now,
    };
  } else {
    if (!previous || previous.state === 'CLOSED' || previous.revision !== input.expectedRevision)
      fail('PLAN_VERSION_CONFLICT', '这版计划已更新或关闭。');
    if (input.action !== 'CLOSE' && !taskPlanMatchesInput(previous, task))
      fail('PLAN_INPUT_CHANGED', '任务内容或授权已有变化，请更新计划并重新批准。');
    plan = { ...previous, version: previous.version + 1, updatedAt: now };
    switch (input.action) {
      case 'APPROVE':
        if (previous.state !== 'DRAFT') fail('PLAN_STATE_INVALID', '当前计划已批准。');
        plan.state = 'APPROVED';
        plan.approvedRevision = plan.revision;
        break;
      case 'START':
        if (previous.approvedRevision !== previous.revision)
          fail('PLAN_APPROVAL_REQUIRED', '请先批准要执行的计划版本。');
        start({ taskId: task.id, expectedRevision: task.revision, maxSteps: input.maxSteps });
        plan.runId = store.getRecord<UserTaskState>('user-state', task.id)?.runId ?? null;
        if (!plan.runId) fail('RUN_NOT_FOUND', '未取得计划执行授权。');
        plan.state = 'EXECUTING';
        break;
      case 'SET_ITEM': {
        const index = plan.items.findIndex((item) => item.id === input.itemId);
        if (index < 0) fail('PLAN_ITEM_NOT_FOUND', '这条待办已移除。');
        plan.items[index] = { ...plan.items[index]!, status: input.status };
        break;
      }
      case 'CLOSE':
        plan.state = 'CLOSED';
        break;
    }
  }
  store.putRecord('task-plan', task.id, TaskPlanSchema.parse(plan));
  store.appendEvent({
    taskId: task.id,
    type: 'TaskPlanChanged',
    payload: {
      action: input.action,
      revision: plan.revision,
      version: plan.version,
      runId: plan.runId,
    },
  });
  return plan;
}
