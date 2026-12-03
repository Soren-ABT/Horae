import { z } from 'zod';
import { KernelClient, type TaskView } from '../../../kernel/src/index.js';
import { type ExecutionBackend } from '../../../kernel/src/execution-runner.js';
import { EXECUTION_ENVIRONMENT } from '../../../contracts/src/execution.js';
import {
  EnableUserExecutionInputSchema,
  RevokeUserExecutionInputSchema,
  GetUserExecutionsInputSchema,
  CancelUserExecutionInputSchema,
  ReconcileUserExecutionInputSchema,
  GetExecutionLogInputSchema,
} from '../../../contracts/src/user-execution.js';
import type { Identity, Applied, Receipt } from '../endpoint-types.js';
export interface ExecutionPorts {
  executionBackend: ExecutionBackend;
  client: Pick<KernelClient, 'request'>;
  background: boolean;
  receipt: (identity: Identity) => Promise<Receipt>;
  abortCommitted: (method: 'desktop.cancelTask' | 'desktop.reviseTask', view: TaskView) => void;
  scheduleExecutionReconciliation: (taskId: string) => void;
  changed: () => void;
}
async function handleExecutionEnvironment(ports: ExecutionPorts, raw: unknown): Promise<unknown> {
  z.nullish(z.never()).parse(raw);
  const probe = await ports.executionBackend.probe();
  return ports.client.request('execution.environmentRegister', probe);
}
async function handleUserExecutions(ports: ExecutionPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.userExecutions', GetUserExecutionsInputSchema.parse(raw));
}
async function handleExecutionLog(ports: ExecutionPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.executionLog', GetExecutionLogInputSchema.parse(raw));
}
async function handleEnableUserExecution(
  ports: ExecutionPorts,
  method:
    | 'desktop.enableUserExecution'
    | 'desktop.revokeUserExecution'
    | 'desktop.cancelUserExecution'
    | 'desktop.reconcileUserExecution',
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input =
    method === 'desktop.enableUserExecution'
      ? EnableUserExecutionInputSchema.parse(raw)
      : method === 'desktop.revokeUserExecution'
        ? RevokeUserExecutionInputSchema.parse(raw)
        : method === 'desktop.cancelUserExecution'
          ? CancelUserExecutionInputSchema.parse(raw)
          : ReconcileUserExecutionInputSchema.parse(raw);
  if (method === 'desktop.enableUserExecution') {
    if (!ports.background) throw new Error('NATIVE_EXECUTION_BOUNDARY_REQUIRED');
    if (
      'environmentId' in input &&
      [
        EXECUTION_ENVIRONMENT.id,
        'node-offline-artifacts-v2',
        'python-offline-artifacts-v1',
      ].includes(input.environmentId)
    )
      await ports.client.request(
        'execution.environmentRegister',
        await ports.executionBackend.probe(),
      );
  }
  const target =
    method === 'desktop.enableUserExecution'
      ? 'control.userEnableExecution'
      : method === 'desktop.revokeUserExecution'
        ? 'control.userRevokeExecution'
        : method === 'desktop.cancelUserExecution'
          ? 'control.userCancelExecution'
          : 'control.userReconcileExecution';
  let view: TaskView;
  try {
    const result = await ports.client.request<Applied<TaskView>>(target, {
      ...identity!,
      input,
    });
    view = result.result;
  } catch (error) {
    const prior = await ports.receipt(identity!).catch(() => ({
      found: false as const,
    }));
    if (!prior.found) throw error;
    view = prior.result as TaskView;
  }
  if (method === 'desktop.enableUserExecution' || method === 'desktop.revokeUserExecution')
    ports.abortCommitted('desktop.reviseTask', view);
  else ports.scheduleExecutionReconciliation(view.task.id);
  ports.changed();
  return view;
}
export const ExecutionEndpoints = {
  'desktop.executionEnvironment': handleExecutionEnvironment,
  'desktop.userExecutions': handleUserExecutions,
  'desktop.executionLog': handleExecutionLog,
  'desktop.enableUserExecution': (
    ports: ExecutionPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleEnableUserExecution(ports, 'desktop.enableUserExecution', raw, identity),
  'desktop.revokeUserExecution': (
    ports: ExecutionPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleEnableUserExecution(ports, 'desktop.revokeUserExecution', raw, identity),
  'desktop.cancelUserExecution': (
    ports: ExecutionPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleEnableUserExecution(ports, 'desktop.cancelUserExecution', raw, identity),
  'desktop.reconcileUserExecution': (
    ports: ExecutionPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleEnableUserExecution(ports, 'desktop.reconcileUserExecution', raw, identity),
};
