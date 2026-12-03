import { randomUUID } from 'node:crypto';
import { IdentifierSchema } from '../../../contracts/src/index.js';
import { KernelClient, command, type TaskView } from '../../../kernel/src/index.js';
import { reasoningCertificatePrompt } from '../../../kernel/src/model-runner.js';
import { CreateModelTaskInputSchema } from '../../../contracts/src/model-task-plan.js';
import { taskPacks } from '../../../verification/src/index.js';
import type { Identity, Applied } from '../endpoint-types.js';
import { CreateInput } from '../endpoint-support.js';
export interface ModelTaskPorts {
  running: () => void;
  client: Pick<KernelClient, 'request' | 'view'>;
  changed: () => void;
  jobs: Map<string, Promise<unknown>>;
  background: boolean;
  startTask: (taskId: string, identity: Identity, localOnly?: boolean) => Promise<unknown>;
  taskMutation: (
    method: 'desktop.cancelTask' | 'desktop.reviseTask',
    taskId: string,
    identity: Identity,
    internal?: boolean,
  ) => Promise<TaskView>;
}
async function handleCreateTask(
  ports: ModelTaskPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = CreateInput.parse(raw);
  const pack = taskPacks[input.mode];
  ports.running();
  const applied = await ports.client.request<Applied<TaskView>>('control.command', {
    ...identity!,
    command: command('task.create', {
      taskId: randomUUID(),
      title: input.title ?? pack.title,
      mode: input.mode,
      budgetLimit: input.budgetLimit,
      criteria: pack.criteria,
      allowedCapabilities: ['fixture.produce'],
      modelBinding: {
        provider: 'mock',
        model: 'fixture-v1',
        revision: 1,
      },
    }),
  });
  ports.changed();
  return applied.result;
}
async function handleCreateModelTask(
  ports: ModelTaskPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = CreateModelTaskInputSchema.parse(raw);
  ports.running();
  const applied = await ports.client.request<Applied<TaskView>>('control.modelCreate', {
    ...identity!,
    ...input,
    taskId: randomUUID(),
    title: input.title ?? '有限归纳证明证书：整数求和定理',
    prompt: reasoningCertificatePrompt(),
  });
  ports.changed();
  return applied.result;
}
async function handleModelTaskPlan(ports: ModelTaskPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.modelTaskPlan', IdentifierSchema.parse(raw));
}
async function handleRunTask(
  ports: ModelTaskPorts,
  method: 'desktop.runTask' | 'desktop.reconcileModelTask',
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  ports.running();
  const taskId = IdentifierSchema.parse(raw);
  const running = ports.jobs.get(taskId);
  if (running) {
    const view = await ports.client.view(taskId);
    if (view.task.modelBinding.provider !== 'mock') {
      const authorized = await ports.client.request<Applied<TaskView>>('control.modelRun', {
        ...identity!,
        taskId,
      });
      return authorized.result;
    }
    return ports.background ? view : running;
  }
  return ports.startTask(taskId, identity!, method === 'desktop.reconcileModelTask');
}
async function handleCancelTask(
  ports: ModelTaskPorts,
  method: 'desktop.cancelTask' | 'desktop.reviseTask',
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  return ports.taskMutation(method, IdentifierSchema.parse(raw), identity!);
}
export const ModelTaskEndpoints = {
  'desktop.createTask': handleCreateTask,
  'desktop.createModelTask': handleCreateModelTask,
  'desktop.modelTaskPlan': handleModelTaskPlan,
  'desktop.runTask': (ports: ModelTaskPorts, raw: unknown, identity: Identity | undefined) =>
    handleRunTask(ports, 'desktop.runTask', raw, identity),
  'desktop.reconcileModelTask': (
    ports: ModelTaskPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleRunTask(ports, 'desktop.reconcileModelTask', raw, identity),
  'desktop.cancelTask': (ports: ModelTaskPorts, raw: unknown, identity: Identity | undefined) =>
    handleCancelTask(ports, 'desktop.cancelTask', raw, identity),
  'desktop.reviseTask': (ports: ModelTaskPorts, raw: unknown, identity: Identity | undefined) =>
    handleCancelTask(ports, 'desktop.reviseTask', raw, identity),
};
