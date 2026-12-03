import { KernelClient, type TaskView } from '../../../kernel/src/index.js';
import { GetUserCollaborationStagesInputSchema } from '../../../contracts/src/user-task.js';
import { ClusterSupervisor } from '../cluster-supervisor.js';
import {
  ConfigureUserClusterInputSchema,
  DisableUserClusterInputSchema,
  UserClusterActionInputSchema,
  GetUserClusterInputSchema,
  type UserClusterView,
} from '../../../contracts/src/cluster.js';
import type { Identity, Applied } from '../endpoint-types.js';
export interface CollaborationPorts {
  client: Pick<KernelClient, 'request'>;
  jobs: Map<string, Promise<unknown>>;
  changed: () => void;
  clusterSupervisor: ClusterSupervisor;
}
async function handleUserCluster(ports: CollaborationPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.userCluster', GetUserClusterInputSchema.parse(raw));
}
async function handleConfigureUserCluster(
  ports: CollaborationPorts,
  method: 'desktop.configureUserCluster' | 'desktop.disableUserCluster',
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input =
    method === 'desktop.configureUserCluster'
      ? ConfigureUserClusterInputSchema.parse(raw)
      : DisableUserClusterInputSchema.parse(raw);
  if (ports.jobs.has(input.taskId)) throw new Error('TASK_EXECUTOR_ACTIVE');
  const result = await ports.client.request<Applied<TaskView>>(
    method === 'desktop.configureUserCluster'
      ? 'control.userClusterConfigure'
      : 'control.userClusterDisable',
    { ...identity!, input },
  );
  ports.changed();
  return result.result;
}
async function handleUserClusterAction(
  ports: CollaborationPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = UserClusterActionInputSchema.parse(raw);
  const result = await ports.client.request<Applied<UserClusterView>>('control.userClusterAction', {
    ...identity!,
    input,
  });
  ports.clusterSupervisor.start(input.taskId);
  ports.changed();
  return result.result;
}
async function handleUserCollaborationStages(
  ports: CollaborationPorts,
  raw: unknown,
): Promise<unknown> {
  return ports.client.request(
    'control.userCollaborationStages',
    GetUserCollaborationStagesInputSchema.parse(raw),
  );
}
export const CollaborationEndpoints = {
  'desktop.userCluster': handleUserCluster,
  'desktop.configureUserCluster': (
    ports: CollaborationPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleConfigureUserCluster(ports, 'desktop.configureUserCluster', raw, identity),
  'desktop.disableUserCluster': (
    ports: CollaborationPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleConfigureUserCluster(ports, 'desktop.disableUserCluster', raw, identity),
  'desktop.userClusterAction': handleUserClusterAction,
  'desktop.userCollaborationStages': handleUserCollaborationStages,
};
