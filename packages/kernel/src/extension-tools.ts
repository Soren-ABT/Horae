import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  ExternalMcpCatalogSchema,
  ExternalMcpConfigSchema,
  type ExternalMcpCatalog,
  type ExternalMcpPluginConfig,
} from '../../contracts/src/external-mcp.js';
import type { ManagedMcpServer } from '../../contracts/src/mcp-registry.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { pluginLock, readPluginPackage, taskPluginProject } from './extensions.js';

type Reads = Pick<Store, 'getRecord'>;
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

function activeSource(store: Reads, config: ExternalMcpPluginConfig) {
  const lock = pluginLock(store, config);
  return lock?.enabled && lock.active?.permissions.includes('tools')
    ? { packageHash: lock.active.packageHash, revision: lock.revision }
    : null;
}

export function pluginMcpBindingCurrent(
  store: Reads,
  server: ManagedMcpServer,
  task?: Task,
): boolean {
  const { config, catalog } = server;
  if (config.transport !== 'plugin') return true;
  if (task && config.projectId && taskPluginProject(store, task) !== config.projectId) return false;
  const source = activeSource(store, config);
  return !!source && catalog?.launchHash === digest([config, source]);
}

export function extensionTools(store: Reads, artifacts: Pick<ArtifactStore, 'read'>, raw: unknown) {
  const config = ExternalMcpConfigSchema.parse(raw);
  if (config.transport !== 'plugin')
    throw new HoraeError('PLUGIN_CONFIG_INVALID', 'Select a plugin tool integration');
  const source = activeSource(store, config);
  if (!source)
    throw new HoraeError(
      'PLUGIN_NOT_ENABLED',
      'Install and enable the plugin with tool permission',
    );
  const pkg = readPluginPackage(artifacts, source.packageHash);
  const tools = [...pkg.tools].sort((a, b) => a.name.localeCompare(b.name));
  const catalog = {
    version: 1 as const,
    serverId: config.id,
    launchHash: digest([config, source]),
    serverInfo: { name: pkg.name.slice(0, 128), version: pkg.version },
    tools: tools.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
      permitted: config.permittedTools.includes(name),
    })),
  };
  const projected: ExternalMcpCatalog = ExternalMcpCatalogSchema.parse({
    ...catalog,
    catalogHash: digest(catalog),
  });
  return {
    catalog: projected,
    source,
    modules: tools.map(({ name, module }) => ({ name, module })),
  };
}
