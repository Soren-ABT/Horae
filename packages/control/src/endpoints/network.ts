import { NetworkCoordinator } from '../network-coordinator.js';
import { KernelClient } from '../../../kernel/src/index.js';
import { GetNetworkInputSchema } from '../../../contracts/src/net.js';
import type { Identity } from '../endpoint-types.js';
import { manageExtensions } from '../extension-management.js';
import { SkillCommandSchema } from '../../../contracts/src/skills.js';
import { ExperienceReviewQuerySchema } from '../../../contracts/src/reviews.js';
import {
  McpGrantChangeSchema,
  McpServerRefSchema,
  McpTaskScopeSchema,
} from '../../../contracts/src/mcp-registry.js';
export interface NetworkPorts {
  client: Pick<KernelClient, 'request'>;
  network: NetworkCoordinator;
  changed: () => void;
}
async function handleUserNetwork(ports: NetworkPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.userNetwork', GetNetworkInputSchema.parse(raw));
}
async function handleStartNetFetch(ports: NetworkPorts, raw: unknown): Promise<unknown> {
  const record = await ports.network.start(raw);
  ports.changed();
  return record;
}
async function handleEnableUserNetwork(
  ports: NetworkPorts,
  method: 'desktop.enableUserNetwork' | 'desktop.revokeUserNetwork',
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  return ports.network.changeGrant(method, raw, identity!);
}
export const NetworkEndpoints = {
  'desktop.stageVideo': (ports: NetworkPorts, raw: unknown) => ports.network.stageVideo(raw),
  'desktop.stageVideoPart': (ports: NetworkPorts, raw: unknown) => ports.network.videos.part(raw),
  'desktop.manageExtensions': (ports: NetworkPorts, raw: unknown) =>
    manageExtensions(ports.client, raw),
  'desktop.manageSkills': (ports: NetworkPorts, raw: unknown) =>
    ports.client.request('skills.manage', SkillCommandSchema.parse(raw)),
  'desktop.readExperienceReview': (ports: NetworkPorts, raw: unknown) =>
    ports.client.request('reviews.readExperience', ExperienceReviewQuerySchema.parse(raw)),
  'desktop.mcpServers': (ports: NetworkPorts) => ports.network.mcp.list(),
  'desktop.mcpServer': (ports: NetworkPorts, raw: unknown) =>
    ports.network.mcp.read(McpServerRefSchema.parse(raw).serverId),
  'desktop.saveMcpServer': (ports: NetworkPorts, raw: unknown) => ports.network.mcp.save(raw),
  'desktop.disableMcpServer': (ports: NetworkPorts, raw: unknown) => ports.network.mcp.disable(raw),
  'desktop.refreshMcpServer': (ports: NetworkPorts, raw: unknown) => ports.network.mcp.refresh(raw),
  'desktop.authorizeMcpServer': (ports: NetworkPorts, raw: unknown) =>
    ports.network.mcp.authorize(raw),
  'desktop.mcpAuthorization': (ports: NetworkPorts, raw: unknown) =>
    ports.network.mcp.authorization(raw),
  'desktop.cancelMcpAuthorization': (ports: NetworkPorts, raw: unknown) =>
    ports.network.mcp.cancelAuthorization(raw),
  'desktop.openMcpApp': (ports: NetworkPorts, raw: unknown) => ports.network.mcpApps.open(raw),
  'desktop.closeMcpApp': (ports: NetworkPorts, raw: unknown) => ports.network.mcpApps.close(raw),
  'desktop.mcpTaskGrants': (ports: NetworkPorts, raw: unknown) =>
    ports.client.request('mcp.taskGrants', McpTaskScopeSchema.parse(raw)),
  'desktop.changeMcpGrant': (ports: NetworkPorts, raw: unknown) =>
    ports.client.request('mcp.changeGrant', McpGrantChangeSchema.parse(raw)),
  'desktop.getWebSearchSettings': (ports: NetworkPorts) => ports.network.webSearchSettings.read(),
  'desktop.configureWebSearch': (ports: NetworkPorts, raw: unknown) =>
    ports.network.webSearchSettings.configure(raw),
  'desktop.userNetwork': handleUserNetwork,
  'desktop.startNetFetch': handleStartNetFetch,
  'desktop.enableUserNetwork': (
    ports: NetworkPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleEnableUserNetwork(ports, 'desktop.enableUserNetwork', raw, identity),
  'desktop.revokeUserNetwork': (
    ports: NetworkPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleEnableUserNetwork(ports, 'desktop.revokeUserNetwork', raw, identity),
};
