import { RuntimeArchitectureControlSchema } from '../../../contracts/src/runtime.js';
import { KernelClient, type TaskView } from '../../../kernel/src/index.js';
import { ClusterSupervisor } from '../cluster-supervisor.js';
import { ModelResourceService } from '../model-resources.js';
import { TaskResourceHandoffInputSchema } from '../../../contracts/src/user-open.js';
import {
  GetTaskModelResourcesInputSchema,
  RefreshTaskModelResourcesInputSchema,
} from '../../../contracts/src/model-resources.js';
import type { Identity, Applied } from '../endpoint-types.js';
export interface RuntimePorts {
  client: Pick<KernelClient, 'request'>;
  changed: () => void;
  clusterSupervisor: ClusterSupervisor;
  continueArchitectureSwitch: (taskId: string) => Promise<void>;
  modelResources: ModelResourceService;
}
async function handleControlTaskArchitecture(
  ports: RuntimePorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = RuntimeArchitectureControlSchema.parse(raw);
  const result = await ports.client.request<Applied<TaskView>>('control.runtimeArchitecture', {
    ...identity!,
    input,
  });
  ports.changed();
  ports.clusterSupervisor.start(input.runtime.taskId);
  await ports.continueArchitectureSwitch(input.runtime.taskId);
  return result.result;
}
async function handleGetTaskModelResources(ports: RuntimePorts, raw: unknown): Promise<unknown> {
  return ports.modelResources.call('snapshot', GetTaskModelResourcesInputSchema.parse(raw).taskId);
}
async function handleRefreshTaskModelResources(
  ports: RuntimePorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = RefreshTaskModelResourcesInputSchema.parse(raw);
  const result = await ports.client.request<Applied<{ snapshot: unknown }>>(
    'control.refreshTaskModelResources',
    { ...identity!, input },
  );
  ports.changed();
  return result.result.snapshot;
}
async function handleHandoffTaskModelResources(
  ports: RuntimePorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = TaskResourceHandoffInputSchema.parse(raw);
  const result = await ports.client.request<Applied<{ view: TaskView }>>(
    'control.handoffTaskModelResources',
    { ...identity!, input },
  );
  ports.clusterSupervisor.abortOwner(input.taskId, result.result.view.task.ownerEpoch - 1);
  ports.changed();
  return result.result.view;
}
export const RuntimeEndpoints = {
  'desktop.controlTaskArchitecture': handleControlTaskArchitecture,
  'desktop.getTaskModelResources': handleGetTaskModelResources,
  'desktop.refreshTaskModelResources': handleRefreshTaskModelResources,
  'desktop.handoffTaskModelResources': handleHandoffTaskModelResources,
};
