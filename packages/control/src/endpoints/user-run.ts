import { remainingReasoningSteps } from '../../../contracts/src/reasoning-run-allowance.js';
import { z } from 'zod';
import { IdentifierSchema } from '../../../contracts/src/index.js';
import { KernelClient, type TaskView } from '../../../kernel/src/index.js';
import { ApplyTaskPlanInputSchema, type TaskPlan } from '../../../contracts/src/task-plan.js';
import {
  AppendUserMessageInputSchema,
  MigrateUserTaskInputSchema,
  PauseUserTaskInputSchema,
  ResumeUserTaskInputSchema,
  StartUserTaskInputSchema,
  type UserTaskView,
} from '../../../contracts/src/user-task.js';

import type { Identity, Applied, Receipt } from '../endpoint-types.js';
export interface UserRunPorts {
  reconcileTask: (taskId: string) => Promise<TaskView>;
  jobs: Map<string, Promise<unknown>>;
  client: Pick<KernelClient, 'request' | 'view'>;
  changed: () => void;
  receipt: (identity: Identity) => Promise<Receipt>;
  userPreflight: (current: UserTaskView) => Promise<void>;
  background: boolean;
  running: () => void;
  scheduleUserTask: (
    authorized: TaskView,
    modelExecutionAllowed?: boolean,
    authorizedRunId?: string,
  ) => void;
  abortCommitted: (method: 'desktop.cancelTask' | 'desktop.reviseTask', view: TaskView) => void;
  scheduleMemoryMaintenance: (authorized: TaskView) => void;
}
async function handleMigrateUserTask(
  ports: UserRunPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = MigrateUserTaskInputSchema.parse(raw);
  if (ports.jobs.has(input.taskId)) throw new Error('TASK_EXECUTOR_ACTIVE');
  try {
    const result = await ports.client.request<Applied<TaskView>>('control.userMigrate', {
      ...identity!,
      input,
    });
    // Strategy configuration only persists authority. Continuing the task
    // requires a separate explicit start with its existing budget.
    ports.changed();
    return result.result;
  } catch (error) {
    const prior = await ports.receipt(identity!).catch(() => ({
      found: false as const,
    }));
    if (prior.found) {
      ports.changed();
      return prior.result;
    }
    throw error;
  }
}
async function handleStartUserTask(
  ports: UserRunPorts,
  method: 'desktop.startUserTask' | 'desktop.resumeUserTask',
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input =
    method === 'desktop.startUserTask'
      ? StartUserTaskInputSchema.parse(raw)
      : ResumeUserTaskInputSchema.parse(raw);
  if (ports.jobs.has(input.taskId)) throw new Error('TASK_EXECUTOR_ACTIVE');
  const current = await ports.client.request<UserTaskView | null>('control.userTask', {
    taskId: input.taskId,
  });
  if (!current) throw new Error('USER_TASK_REQUIRED');
  const ledger = await ports.client.view(input.taskId);
  const localOnly =
    method === 'desktop.resumeUserTask' &&
    'runId' in input &&
    current.run?.id === input.runId &&
    remainingReasoningSteps(current.run) <= 0 &&
    !ledger.operations.some(
      (operation) =>
        operation.capability === 'model.generate' &&
        operation.status === 'ADMITTED' &&
        operation.inputVersion === ledger.task.inputVersion &&
        operation.contractVersion === ledger.task.contractVersion,
    );
  if (!localOnly) await ports.userPreflight(current);
  else if (!ports.background) {
    const pending = await ports.client.request<Array<{ call: { name: string } }>>(
      'user.toolPending',
      { taskId: input.taskId },
    );
    if (pending.some((tool) => tool.call.name === 'workspace.run'))
      throw new Error('NATIVE_EXECUTION_BOUNDARY_REQUIRED');
  }
  ports.running();
  const result = await ports.client.request<Applied<TaskView>>(
    method === 'desktop.startUserTask' ? 'control.userStart' : 'control.userResume',
    { ...identity!, input },
  );
  if (result.applied) ports.scheduleUserTask(result.result, !localOnly);
  ports.changed();
  return result.result;
}
async function handleAppendUserMessage(
  ports: UserRunPorts,
  method: 'desktop.appendUserMessage' | 'desktop.pauseUserTask',
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input =
    method === 'desktop.appendUserMessage'
      ? AppendUserMessageInputSchema.parse(raw)
      : PauseUserTaskInputSchema.parse(raw);
  try {
    const result = await ports.client.request<Applied<TaskView>>(
      method === 'desktop.appendUserMessage'
        ? 'control.userAppend'
        : 'control.userPause',
      { ...identity!, input },
    );
    if (method === 'desktop.appendUserMessage')
      ports.abortCommitted('desktop.reviseTask', result.result);
    ports.changed();
    return result.result;
  } catch (error) {
    const prior = await ports.receipt(identity!).catch(() => ({
      found: false as const,
    }));
    if (prior.found) {
      if (method === 'desktop.appendUserMessage')
        ports.abortCommitted('desktop.reviseTask', prior.result as TaskView);
      ports.changed();
      return prior.result;
    }
    throw error;
  }
}
async function handleReconcileUserTask(
  ports: UserRunPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = z.strictObject({ taskId: IdentifierSchema }).parse(raw);
  const result = await ports.client.request<Applied<TaskView>>('control.userReconcile', {
    ...identity!,
    input,
  });
  if (!result.applied || ports.jobs.has(input.taskId)) return result.result;
  const work = ports.reconcileTask(input.taskId).finally(() => {
    ports.jobs.delete(input.taskId);
    ports.changed();
  });
  ports.jobs.set(input.taskId, work);
  return work;
}
export const UserRunEndpoints = {
  'desktop.applyTaskPlan': async (ports: UserRunPorts, raw: unknown, identity?: Identity) => {
    const input = ApplyTaskPlanInputSchema.parse(raw);
    if (input.action === 'START') {
      if (ports.jobs.has(input.taskId)) throw new Error('TASK_EXECUTOR_ACTIVE');
      const current = await ports.client.request<UserTaskView | null>('control.userTask', {
        taskId: input.taskId,
      });
      if (!current) throw new Error('USER_TASK_REQUIRED');
      await ports.userPreflight(current);
    }
    ports.running();
    const { result } = await ports.client.request<Applied<TaskPlan>>('control.applyTaskPlan', {
      ...identity!,
      input,
    });
    if (input.action === 'START' && result.runId) {
      const current = await ports.client.request<UserTaskView | null>('control.userTask', {
        taskId: input.taskId,
      });
      if (current?.run?.id === result.runId)
        ports.scheduleUserTask(current.view, true, result.runId);
    }
    ports.changed();
    return result;
  },
  'desktop.migrateUserTask': (ports: UserRunPorts, raw: unknown, identity: Identity | undefined) =>
    handleMigrateUserTask(ports, raw, identity),
  'desktop.startUserTask': (ports: UserRunPorts, raw: unknown, identity: Identity | undefined) =>
    handleStartUserTask(ports, 'desktop.startUserTask', raw, identity),
  'desktop.resumeUserTask': (ports: UserRunPorts, raw: unknown, identity: Identity | undefined) =>
    handleStartUserTask(ports, 'desktop.resumeUserTask', raw, identity),
  'desktop.appendUserMessage': (
    ports: UserRunPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleAppendUserMessage(ports, 'desktop.appendUserMessage', raw, identity),
  'desktop.pauseUserTask': (ports: UserRunPorts, raw: unknown, identity: Identity | undefined) =>
    handleAppendUserMessage(ports, 'desktop.pauseUserTask', raw, identity),
  'desktop.reconcileUserTask': handleReconcileUserTask,
};
