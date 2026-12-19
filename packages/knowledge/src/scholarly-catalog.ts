import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson } from '../../contracts/src/index.js';
import { scholarlyTools, mcpPresets } from '../../contracts/src/mcp-presets.js';
import {
  ExternalMcpCatalogSchema,
  type ExternalMcpConfig,
} from '../../contracts/src/external-mcp.js';
import type { ManagedMcpServer } from '../../contracts/src/mcp-registry.js';

const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
export function scholarlyCatalog(config: ExternalMcpConfig) {
  const tools = Object.entries(scholarlyTools)
    .sort(([a], [b]) => a.localeCompare(b, 'en'))
    .map(([name, tool]) => ({
      name,
      description: tool.description,
      inputSchema: JSON.parse(
        JSON.stringify(z.toJSONSchema(tool.schema, { unrepresentable: 'any' })),
      ) as Record<string, unknown>,
      permitted: config.permittedTools.includes(name),
    }));
  const body = {
    version: 1,
    serverId: config.id,
    launchHash: hash(config),
    serverInfo: { name: 'Horae arXiv', version: '1.0.0' },
    tools,
  };
  return ExternalMcpCatalogSchema.parse({ ...body, catalogHash: hash(body) });
}
export function defaultMcpServers(): ManagedMcpServer[] {
  return mcpPresets.map(({ config }) => ({
    config,
    revision: 1,
    status: config.transport === 'builtin' ? 'READY' : 'AUTH_REQUIRED',
    credentialRef: null,
    catalog: config.transport === 'builtin' ? scholarlyCatalog(config) : null,
    checkedAt: null,
    lastError: null,
  }));
}
